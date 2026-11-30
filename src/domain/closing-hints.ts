import type { Count, State } from './types.ts';
export function closingHints(state: State, shiftId: string, count: Count) {
  const result: { label: string; correction: Record<string, unknown> }[] = [];
  const orders = state.orders.filter((o) => o.shiftId === shiftId && o.status === 'paid');
  for (const size of state.sizes.filter((s) => s.active && s.cups)) {
    const delta = count.differences?.['cup:' + size.id] ?? 0;
    if (delta === -1 && size.plainPrice === count.difference && size.plainPrice !== size.alcoholPrice)
      result.push({
        label: 'Sobra el precio de un ' + size.name + ' sin licor y falta el vaso. ¿Venta sin registrar?',
        correction: {
          kind: 'sale_add',
          sizeId: size.id,
          alcohol: false,
          flavorId: 'bomba',
          method: 'cash',
          notes: 'Venta sin registrar detectada en la revisión',
        },
      });
    for (const order of orders.filter(
      (o) => o.lines.length === 1 && o.lines[0].quantity === 1 && o.lines[0].sizeId === size.id,
    )) {
      if (delta === 1 && count.difference === -order.total)
        result.push({
          label: 'Sobra un vaso y falta el valor del pedido #' + order.number + '. ¿Venta registrada de más?',
          correction: {
            kind: 'sale_void',
            orderId: order.id,
            notes: 'Venta de más detectada en la revisión',
          },
        });
      if (delta !== 1 || order.lines[0].discount) continue;
      for (const target of state.sizes.filter(
        (s) => s.active && s.cups && count.differences?.['cup:' + s.id] === -1,
      )) {
        const flavor = state.flavors.find((f) => f.id === order.lines[0].flavorId),
          price = flavor?.alcohol ? target.alcoholPrice : target.plainPrice;
        if (price !== null && price - order.lines[0].unitPrice === count.difference)
          result.push({
            label:
              'Falta un ' +
              target.name +
              ' y sobra un ' +
              size.name +
              ' en el pedido #' +
              order.number +
              '. ¿Tamaño mal digitado?',
            correction: {
              kind: 'sale_change',
              lineId: order.lines[0].id,
              sizeId: target.id,
              method: 'cash',
              notes: 'Tamaño equivocado detectado en la revisión',
            },
          });
      }
    }
  }
  for (const [key, delta] of Object.entries(count.paymentDifferences ?? {})) {
    if (!key.startsWith('transfer:') || !delta || delta !== -(count.difference ?? 0)) continue;
    for (const order of orders.filter((o) => o.total === Math.abs(delta))) {
      const method = delta > 0 ? 'transfer' : 'cash';
      if (
        !state.payments.some((p) => p.orderId === order.id && p.amount > 0 && (p.method ?? 'cash') !== method)
      )
        continue;
      result.push({
        label:
          'El efectivo y la cuenta difieren por el valor del pedido #' +
          order.number +
          '. ¿Medio de pago equivocado?',
        correction: {
          kind: 'payment',
          orderId: order.id,
          method,
          accountId: key.slice(9),
          notes: 'Cruce de medio de pago detectado en la revisión',
        },
      });
    }
  }
  return result.slice(0, 12);
}
