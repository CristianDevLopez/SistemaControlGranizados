import { effectiveCounts } from './effective-counts.ts';
import { COOLER_SIZE_ID } from './initial.ts';
import { currentPayments, paymentMethod } from './payment-methods.ts';
import type { Count, ID, Order, Request, State } from './types.ts';

/**
 * Principio 3 aplicado a las anulaciones de venta: lo pendiente explica, nunca bloquea.
 *
 * Anular es solo para una venta mal registrada (dos veces, otro sabor u otro tamaño) o que el cliente
 * no quiso: todo vuelve al inventario. Lo que se botó se reporta aparte como daño.
 *
 * Mientras una anulación está pendiente:
 * - la plata de esa venta ya no se espera en el cierre: ni el efectivo ni el comprobante de la
 *   transferencia (la venta corregida trae el suyo);
 * - lo entregado sigue en el local: el conteo de apertura o cierre lo espera y guarda cuáles explicó
 *   (`Count.explainedVoids`, solo de artículos contados).
 *
 * Así, después del ajuste del conteo, el inventario queda en lo contado menos lo explicado. Al decidir
 * la anulación, lo explicado vuelve al inventario (aprobada o rechazada, porque el conteo vio que
 * estaba). Lo que un conteo midió sin explicarlo ya quedó en lo que había y no se toca otra vez.
 */

export const VOID_REASONS = [
  'El cliente se arrepintió',
  'Se registró dos veces',
  'Error en el pedido',
  'Otro',
] as const;

/**
 * Motivos del formulario anterior. El servidor los sigue aceptando, con su nota obligatoria, para que
 * una caja que aún tenga la versión anterior (o una solicitud en cola sin conexión) pueda sincronizar.
 */
export const LEGACY_VOID_REASONS = [
  'No se cobró / error al digitar',
  'Se le devolvió al cliente',
  'Se cambió por otro producto',
] as const;

const DELIVERY_REASONS = ['delivery', 'replacement_delivery', 'closing_sale', 'closing_product_change'];

/** El artículo del inventario al que vuelve lo entregado (los vasos de nevera se cuentan como nevera). */
export const voidArticle = (article: string) => (article === `cup:${COOLER_SIZE_ID}` ? 'nevera' : article);

/** La solicitud de anulación todavía pendiente de una venta, si la hay. */
export function pendingVoidRequest(state: State, order: Order) {
  if (order.status !== 'void_requested') return undefined;
  return state.requests.find(
    (request) => request.type === 'void' && request.status === 'pending' && request.referenceId === order.id,
  );
}

/** Lo que la venta sacó del inventario al entregarse, por artículo contado. */
export function deliveredStock(state: State, order: Order) {
  const result: Record<string, number> = {};
  for (const item of state.stock) {
    if (item.referenceId !== order.id || !DELIVERY_REASONS.includes(item.reason)) continue;
    const article = voidArticle(item.article);
    result[article] = (result[article] ?? 0) - item.quantity;
  }
  return Object.fromEntries(Object.entries(result).filter(([, n]) => n > 0));
}

function deliveredAt(state: State, order: Order) {
  let latest = '';
  for (const item of state.stock)
    if (item.referenceId === order.id && DELIVERY_REASONS.includes(item.reason) && item.at > latest)
      latest = item.at;
  return latest;
}

const cutoff = (count: Count) => count.cutoffAt ?? count.at;

/** Conteos vigentes que miden existencias, del más antiguo al más reciente. */
export function measuringCounts(state: State) {
  return effectiveCounts(state)
    .filter((count) => count.kind !== 'receipt')
    .sort((a, b) => cutoff(a).localeCompare(cutoff(b)));
}

/** El primer conteo vigente que midió ese artículo después de entregar la venta. */
export function measuringCount(
  state: State,
  order: Order,
  article: string,
  counts: Count[] = measuringCounts(state),
) {
  const since = deliveredAt(state, order);
  return counts.find((count) => Object.hasOwn(count.items, article) && cutoff(count) >= since);
}

/**
 * Lo entregado de la venta que el inventario todavía da por vendido: ningún conteo lo midió después
 * de la entrega, o el primero que lo midió lo dio por explicado (`explainedBy`).
 */
export function voidStockOut(
  state: State,
  request: Request,
  order: Order,
  counts: Count[] = measuringCounts(state),
) {
  const result: Record<string, { quantity: number; explainedBy?: Count }> = {};
  for (const [article, quantity] of Object.entries(deliveredStock(state, order))) {
    const measured = measuringCount(state, order, article, counts);
    if (!measured) result[article] = { quantity };
    else if (measured.explainedVoids?.[request.id]?.[article] !== undefined)
      result[article] = { quantity, explainedBy: measured };
  }
  return result;
}

/**
 * Anulaciones pendientes que el conteo debe esperar en el local, por solicitud: lo entregado de los
 * artículos contados que el inventario todavía da por vendido.
 */
export function pendingVoids(state: State, articles: Iterable<string>) {
  const keys = new Set(articles);
  let counts: Count[] | undefined;
  const result: Record<ID, Record<string, number>> = {};
  for (const order of state.orders) {
    const request = pendingVoidRequest(state, order);
    if (!request) continue;
    const parts = Object.fromEntries(
      Object.entries(voidStockOut(state, request, order, (counts ??= measuringCounts(state))))
        .filter(([article]) => keys.has(article))
        .map(([article, { quantity }]) => [article, quantity]),
    );
    if (Object.keys(parts).length) result[request.id] = parts;
  }
  return result;
}

const pendingOrderIds = (state: State) =>
  new Set(state.orders.filter((order) => pendingVoidRequest(state, order)).map((order) => order.id));

/**
 * Efectivo de las ventas del turno con anulación pendiente, cobrado hasta `until`. Se trata como si
 * ya se hubiera devuelto, igual que al aprobarla (el pago se revierte en su hora original).
 */
export function pendingVoidCash(state: State, shiftId: ID, until?: string) {
  if (!state.settings[0]?.v4Enabled) return 0;
  const orders = pendingOrderIds(state);
  if (!orders.size) return 0;
  return currentPayments(state.payments)
    .filter(
      (payment) =>
        payment.shiftId === shiftId &&
        orders.has(payment.orderId) &&
        paymentMethod(payment) === 'cash' &&
        (!until || payment.at <= until),
    )
    .reduce((sum, payment) => sum + payment.amount, 0);
}

/**
 * Transferencias de las ventas del turno con anulación pendiente, por solicitud y por cuenta
 * (`transfer:<cuenta>`). El cierre no espera esos comprobantes: la venta corregida trae el suyo.
 */
export function pendingVoidTransfersByRequest(state: State, shiftId: ID) {
  const result: Record<ID, Record<string, number>> = {};
  if (!state.settings[0]?.v4Enabled) return result;
  for (const order of state.orders) {
    const request = order.shiftId === shiftId ? pendingVoidRequest(state, order) : undefined;
    if (!request) continue;
    const transfers = orderTransfers(state, order);
    if (Object.keys(transfers).length) result[request.id] = transfers;
  }
  return result;
}

/** Lo mismo, sumado por cuenta. */
export function pendingVoidTransfers(state: State, shiftId: ID) {
  const result: Record<string, number> = {};
  for (const parts of Object.values(pendingVoidTransfersByRequest(state, shiftId)))
    for (const [key, amount] of Object.entries(parts)) result[key] = (result[key] ?? 0) + amount;
  return result;
}

/**
 * Anulaciones de ventas del turno que estaban pendientes al contar el cierre y después se rechazaron:
 * la venta sigue, así que el conteo ya no cuadra con lo esperado (plata, comprobantes o vasos).
 */
export function voidsRejectedSinceCount(state: State, count: Count) {
  const countedAt = count.cutoffAt ?? count.at;
  const receivedAt = count.receivedAt ?? count.at;
  return state.requests.filter((request) => {
    if (request.type !== 'void' || request.status !== 'rejected') return false;
    const order = state.orders.find((item) => item.id === request.referenceId);
    return (
      order?.shiftId === count.shiftId && request.at <= countedAt && (request.reviewedAt ?? '') >= receivedAt
    );
  });
}

/** Transferencias de una venta en su turno, por cuenta (`transfer:<cuenta>`). */
export function orderTransfers(state: State, order: Order) {
  const result: Record<string, number> = {};
  for (const payment of currentPayments(state.payments))
    if (
      payment.orderId === order.id &&
      payment.shiftId === order.shiftId &&
      paymentMethod(payment) === 'transfer' &&
      payment.accountId
    )
      result[`transfer:${payment.accountId}`] =
        (result[`transfer:${payment.accountId}`] ?? 0) + payment.amount;
  return result;
}

/** Efectivo de una venta cobrado en su turno hasta `until`. */
export function orderCash(state: State, order: Order, until?: string) {
  return currentPayments(state.payments)
    .filter(
      (payment) =>
        payment.orderId === order.id &&
        payment.shiftId === order.shiftId &&
        paymentMethod(payment) === 'cash' &&
        (!until || payment.at <= until),
    )
    .reduce((sum, payment) => sum + payment.amount, 0);
}

/** Anulaciones que `count` daba por explicadas y ya se rechazaron. */
export function rejectedVoids(state: State, count: Count) {
  return Object.keys(count.explainedVoids ?? {}).filter(
    (requestId) => state.requests.find((request) => request.id === requestId)?.status === 'rejected',
  );
}

/**
 * Parte del sobrante de un conteo que se explica por anulaciones aprobadas que ese conteo midió sin
 * esperarlas (se pidieron después, o antes de este cambio): no es un sobrante real.
 */
export function voidAbsorbedSurplus(
  state: State,
  count: Count,
  article: string,
  counts: Count[] = measuringCounts(state),
) {
  const surplus = Math.max(0, count.differences?.[article] ?? 0);
  if (!surplus) return 0;
  const original = count.revisesId ? state.counts.find((item) => item.id === count.revisesId) : undefined;
  let total = 0;
  for (const request of state.requests) {
    if (request.type !== 'void' || request.status !== 'approved') continue;
    const order = state.orders.find((item) => item.id === request.referenceId);
    if (!order || count.explainedVoids?.[request.id]?.[article] !== undefined) continue;
    const measured = measuringCount(state, order, article, counts);
    if (measured && (measured.id === count.id || measured.id === original?.id))
      total += deliveredStock(state, order)[article] ?? 0;
  }
  return Math.min(surplus, total);
}
