import { currentPayments, paymentMethod } from './payment-methods.ts';
import type { Actor, Command, Order, Request, State } from './types.ts';

type Product = { id?: string; sizeId: string; flavorId: string; flavorIds?: string[]; quantity: number };
const products = (lines: Product[], withIds = true) => {
  if (
    !Array.isArray(lines) ||
    lines.some(
      (line) =>
        !line ||
        typeof line.sizeId !== 'string' ||
        typeof line.flavorId !== 'string' ||
        !Number.isSafeInteger(line.quantity) ||
        line.quantity <= 0 ||
        (line.flavorIds !== undefined &&
          (!Array.isArray(line.flavorIds) || line.flavorIds.some((id) => typeof id !== 'string'))),
    )
  )
    return;
  return lines
    .map((line) => [
      withIds ? line.id : '',
      line.sizeId,
      [...(line.flavorIds?.length ? line.flavorIds : [line.flavorId])].sort(),
      line.quantity,
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
};
const additions = (items: { id: string; quantity: number }[] = []) => {
  if (
    !Array.isArray(items) ||
    items.some(
      (item) =>
        !item || typeof item.id !== 'string' || !Number.isSafeInteger(item.quantity) || item.quantity <= 0,
    )
  )
    return;
  return items
    .map((item) => [item.id, item.quantity])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
};
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Guarda la intención antes de encolar; no contiene precios ni credenciales privadas. */
export function orderSyncIntent(order: Order, command: Command) {
  const quantities = command.payload.quantities as Record<string, number> | undefined;
  return {
    products: products(order.lines),
    additions: additions(order.additions),
    customerName: order.customerName ?? '',
    deliveryBefore: Object.fromEntries(order.lines.map((line) => [line.id, line.delivered])),
    deliveryTarget: Object.fromEntries(
      order.lines.map((line) => [
        line.id,
        command.type === 'pay' || !quantities ? line.quantity : line.delivered + (quantities[line.id] ?? 0),
      ]),
    ),
  };
}

/** Solo reconoce efectos ya presentes. Nunca aplica dinero, productos ni inventario. */
export function compareRecordedOrder(state: State, command: Command, orderId?: string) {
  const order = state.orders.find((item) => item.id === orderId);
  const no = (reason: string) => ({ matches: false, reason });
  const yes = {
    matches: true,
    reason: 'El registro del mismo pedido ya coincide con la operación pendiente.',
  };
  if (!order || (command.shiftId && command.shiftId !== order.shiftId))
    return no('No se encontró el mismo pedido en el turno original.');
  const p = command.payload as Record<string, any>;
  const intent = p.syncIntent;
  if (command.type === 'update_order' || command.type === 'create_order') {
    if (
      intent &&
      (!equal(intent.products, products(order.lines)) ||
        !equal(intent.additions, additions(order.additions)) ||
        intent.customerName !== (order.customerName ?? ''))
    )
      return no(
        'El resultado completo del intento tiene productos, adiciones o nombre diferentes de los guardados.',
      );
    if (command.type === 'create_order' && !Array.isArray(p.lines))
      return no('El intento no conserva sus productos originales.');
    if (
      command.type === 'create_order' &&
      (order.sellerId !== command.actorId || order.createdAt !== command.at)
    )
      return no('La referencia pertenece a otra creación de pedido.');
    if (!['open', 'paid'].includes(order.status)) return no('El pedido fue anulado o tiene otra novedad.');
    if (
      p.lines !== undefined &&
      (!Array.isArray(p.lines) ||
        !equal(
          products(p.lines, command.type !== 'create_order'),
          products(order.lines, command.type !== 'create_order'),
        ))
    )
      return no('Los productos, sabores o cantidades del intento son diferentes de los guardados.');
    if (
      (p.additions !== undefined || command.type === 'create_order') &&
      (!Array.isArray(p.additions ?? []) || !equal(additions(p.additions), additions(order.additions)))
    )
      return no('Las adiciones del intento son diferentes de las guardadas.');
    if (
      (p.customerName !== undefined || command.type === 'create_order') &&
      String(p.customerName ?? '').trim() !== (order.customerName ?? '')
    )
      return no('El nombre del pedido es diferente del guardado.');
    if (
      command.type === 'update_order' &&
      p.lines === undefined &&
      p.additions === undefined &&
      p.customerName === undefined
    )
      return no('El intento no contiene cambios que puedan comprobarse.');
    return yes;
  }
  if (command.type === 'pay') {
    if (order.status !== 'paid') return no('El pedido todavía no tiene un cobro vigente confirmado.');
    if (order.replacesId || order.paymentCredit || order.paymentTransferFromId)
      return no('La venta tiene una corrección o un saldo trasladado que requiere revisión.');
    const payments = currentPayments(state.payments).filter((item) => item.orderId === order.id);
    const payment = payments[0];
    if (
      payments.length !== 1 ||
      !payment ||
      payment.amount !== p.expectedTotal ||
      order.total !== p.expectedTotal
    )
      return no('El importe o los pagos vigentes no coinciden con el cobro intentado.');
    if (
      payment.shiftId !== order.shiftId ||
      paymentMethod(payment) !== (p.method ?? 'cash') ||
      (paymentMethod(payment) === 'transfer' &&
        (payment.accountId !== p.accountId || (payment.reference ?? '') !== String(p.reference ?? '').trim()))
    )
      return no('El medio de pago, la cuenta o el comprobante son diferentes.');
    if (intent) {
      if (
        !equal(intent.products, products(order.lines)) ||
        !equal(intent.additions, additions(order.additions))
      )
        return no('Los productos o las adiciones del cobro son diferentes de los guardados.');
    } else if (payment.eventId !== command.id && order.paidAt !== command.at)
      return no('Este intento antiguo no conserva los productos del cobro para comprobar su coincidencia.');
    const usedCodes = [
      ...new Set(
        order.lines.flatMap((line) =>
          (line.appliedRules ?? []).flatMap((rule) => (rule.couponCode ? [rule.couponCode] : [])),
        ),
      ),
    ].sort();
    if (!Array.isArray(p.codes ?? []) || !equal([...(p.codes ?? [])].sort(), usedCodes))
      return no('Los cupones del intento no coinciden con los aplicados.');
    if (p.deliver === true && order.lines.some((line) => line.delivered !== line.quantity))
      return no('El cobro existe, pero falta registrar parte de la entrega.');
    return yes;
  }
  if (command.type === 'deliver') {
    if (
      !intent ||
      !['open', 'paid'].includes(order.status) ||
      !equal(intent.products, products(order.lines)) ||
      !equal(intent.additions, additions(order.additions))
    )
      return no('No se puede comprobar la entrega con los productos originales del intento.');
    if (order.lines.some((line) => line.delivered !== intent.deliveryTarget?.[line.id]))
      return no('Las cantidades entregadas no coinciden con las del intento.');
    return yes;
  }
  return no('Esta operación requiere su revisión específica.');
}

/** Una cadena de ediciones absolutas puede cerrarse al comprobar su resultado final. */
export function matchingSyncRequests(state: State, command: Command, orderId: string) {
  const rootId =
    typeof command.payload.syncAfterConflict === 'string' ? command.payload.syncAfterConflict : command.id;
  const root = state.requests.find((request) => request.id === rootId && request.type === 'sync');
  return state.requests.filter((request) => {
    const source = request.originalCommand;
    if (
      request.type !== 'sync' ||
      request.status !== 'pending' ||
      !source ||
      request.by !== command.actorId ||
      source.actorId !== command.actorId ||
      source.deviceId !== command.deviceId ||
      source.shiftId !== command.shiftId ||
      source.payload.orderId !== orderId
    )
      return false;
    if (request.id === command.id) return true;
    const sameChain =
      command.type === 'update_order' &&
      root?.originalCommand?.type === 'update_order' &&
      source.type === 'update_order' &&
      source.sequence < command.sequence &&
      Date.parse(source.at) <= Date.parse(command.at) &&
      (request.id === rootId || source.payload.syncAfterConflict === rootId);
    if (!sameChain) return false;
    // Las colas antiguas no guardaban el estado final completo. No dar por cumplido
    // un nombre o una adición anteriores si el último intento no los sobrescribe.
    if (!command.payload.syncIntent) {
      const inherited: Command = { ...source, payload: { orderId } };
      for (const field of ['lines', 'additions', 'customerName'])
        if (source.payload[field] !== undefined && command.payload[field] === undefined)
          inherited.payload[field] = source.payload[field];
      if (
        Object.keys(inherited.payload).length > 1 &&
        !compareRecordedOrder(state, inherited, orderId).matches
      )
        return false;
    }
    return true;
  });
}

export function markSyncMatched(requests: Request[], orderId: string, actor: Actor, at: string) {
  for (const request of requests) {
    request.status = 'approved';
    request.resolutionAction = 'matched';
    request.resolutionId = orderId;
    request.resolutionNotes =
      'Coincidencia comprobada automáticamente con el mismo pedido. Sin nuevos cobros ni movimientos de inventario.';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
  }
}
