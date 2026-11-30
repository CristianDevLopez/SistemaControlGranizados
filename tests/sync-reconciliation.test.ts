import { expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { compareRecordedOrder, orderSyncIntent } from '../src/domain/sync-reconciliation.ts';
import { admin, cashier, cmd, fixture, ids, NOW, order, run, support } from './support/fixture.ts';
import type { Command, State } from '../src/domain/types.ts';

function paid() {
  const created = order(fixture());
  const payment = cmd('pay', {
    orderId: created.order.id,
    expectedVersion: created.order.version,
    expectedTotal: created.order.total,
    deliver: true,
    method: 'transfer',
    accountId: ids.location,
  });
  payment.payload.syncIntent = orderSyncIntent(created.order, payment);
  const state = applyCommand(created.state, payment, cashier, NOW).state;
  return { state, payment, sale: state.orders[0] };
}
function review(state: State, source: Command) {
  state.requests.push({
    id: source.id,
    type: 'sync',
    status: 'pending',
    by: source.actorId,
    at: NOW,
    notes: 'Conflicto',
    originalCommand: source,
  });
}
const business = (state: State) => ({
  orders: state.orders,
  payments: state.payments,
  deliveries: state.deliveries,
  stock: state.stock,
  counts: state.counts,
});

it('reconoce el mismo cobro con otra operación sin repetir dinero ni inventario', () => {
  const { state, payment, sale } = paid();
  const retry = { ...payment, id: crypto.randomUUID() };
  review(state, retry);
  const result = applyCommand(state, retry, cashier, NOW);
  expect(result.result.code).toBe('SYNC_MATCHED');
  expect(business(result.state)).toEqual(business(state));
  expect(result.state.requests[0]).toMatchObject({
    status: 'approved',
    resolutionAction: 'matched',
    resolutionId: sale.id,
  });
});
it.each([
  [
    'importe',
    (p: Command) => {
      p.payload.expectedTotal = 1;
    },
  ],
  [
    'medio',
    (p: Command) => {
      p.payload.method = 'cash';
    },
  ],
  [
    'cuenta',
    (p: Command) => {
      p.payload.accountId = crypto.randomUUID();
    },
  ],
  [
    'comprobante',
    (p: Command) => {
      p.payload.reference = 'otra transferencia';
    },
  ],
  [
    'productos',
    (p: Command) => {
      (p.payload.syncIntent as any).products[0][3] = 9;
    },
  ],
  [
    'cupones',
    (p: Command) => {
      p.payload.codes = ['otro'];
    },
  ],
] as const)('conserva para revisión un cobro con diferencia de %s', (_, change) => {
  const { state, payment, sale } = paid();
  const source = structuredClone(payment);
  source.id = crypto.randomUUID();
  change(source);
  expect(compareRecordedOrder(state, source, sale.id).matches).toBe(false);
  review(state, source);
  expect(() =>
    run(
      state,
      'v4',
      { action: 'sync_reregister', requestId: source.id, verified: true, notes: 'Verificado' },
      admin,
    ),
  ).toThrow();
  expect(state.requests[0].status).toBe('pending');
});
it('no confunde un cobro con una entrega faltante ni un pago revertido', () => {
  const { state, payment, sale } = paid();
  sale.lines[0].delivered = 0;
  expect(compareRecordedOrder(state, payment, sale.id).reason).toMatch(/entrega/);
  sale.lines[0].delivered = sale.lines[0].quantity;
  state.payments.push({
    ...state.payments[0],
    id: crypto.randomUUID(),
    reversesId: state.payments[0].id,
    amount: -sale.total,
  });
  expect(compareRecordedOrder(state, payment, sale.id).matches).toBe(false);
});
it('la edición final idéntica cierra solo su cadena de ediciones del mismo equipo', () => {
  const { state, sale } = paid();
  const original = cmd(
    'update_order',
    { orderId: sale.id, expectedVersion: 1, lines: sale.lines.map((line) => ({ ...line, quantity: 2 })) },
    cashier,
    { sequence: 2425 },
  );
  review(state, original);
  const middle = cmd(
    'update_order',
    {
      ...original.payload,
      syncAfterConflict: original.id,
      lines: sale.lines.map((line) => ({ ...line, quantity: 3 })),
    },
    cashier,
    { sequence: 2426 },
  );
  review(state, middle);
  const final = cmd(
    'update_order',
    { orderId: sale.id, expectedVersion: 5, syncAfterConflict: original.id, lines: sale.lines },
    cashier,
    { sequence: 2427 },
  );
  review(state, final);
  const unrelated = cmd('pay', { orderId: sale.id, syncAfterConflict: original.id }, cashier, {
    sequence: 2426,
  });
  review(state, unrelated);
  const otherDevice = { ...middle, id: crypto.randomUUID(), deviceId: support.deviceId };
  review(state, otherDevice);
  const result = applyCommand(state, final, cashier, NOW);
  expect(result.result.code).toBe('SYNC_MATCHED');
  expect(result.state.requests.slice(0, 3).every((r) => r.resolutionAction === 'matched')).toBe(true);
  expect(result.state.requests.slice(3).every((r) => r.status === 'pending')).toBe(true);
  expect(business(result.state)).toEqual(business(state));
});
it('comprueba una cola antigua sin exigir volver a registrar ni modificar turnos cerrados', () => {
  const { state, sale } = paid();
  state.shifts[0].status = 'closed';
  const source = cmd('update_order', { orderId: sale.id, expectedVersion: 2, lines: sale.lines });
  review(state, source);
  const result = run(state, 'v4', { action: 'sync_check', requestIds: [source.id] }, cashier);
  expect(result.state.requests[0].resolutionAction).toBe('matched');
  expect(business(result.state)).toEqual(business(state));
  expect(() => run(state, 'v4', { action: 'sync_check', requestIds: [source.id] }, support)).toThrow();
});
it('impide vincular una venta o un cierre ajenos aunque existan', () => {
  const { state, sale } = paid();
  const source = cmd('update_order', { orderId: sale.id, expectedVersion: 1, lines: sale.lines });
  review(state, source);
  const unrelated = order(state);
  expect(() =>
    run(
      unrelated.state,
      'resolve_request',
      {
        requestId: source.id,
        approve: true,
        resolutionId: unrelated.order.id,
        resolutionNotes: 'Verificado',
      },
      admin,
    ),
  ).toThrow(/mismo pedido/);
  const linked = run(
    state,
    'resolve_request',
    { requestId: source.id, approve: true, resolutionId: sale.id, resolutionNotes: 'Verificado' },
    admin,
  ).state;
  expect(business(linked)).toEqual(business(state));
});
it('no reconoce una creación con igual identificador pero productos diferentes', () => {
  const created = order(fixture());
  const source = cmd('create_order', {
    orderId: created.order.id,
    lines: [{ ...created.order.lines[0], quantity: 9 }],
  });
  expect(compareRecordedOrder(created.state, source, created.order.id).matches).toBe(false);
});
it('una entrega parcial reconocida no se vuelve a sumar', () => {
  const created = order(fixture());
  const source = cmd('deliver', {
    orderId: created.order.id,
    expectedVersion: 1,
    quantities: { [created.order.lines[0].id]: 1 },
  });
  source.payload.syncIntent = orderSyncIntent(created.order, source);
  const state = applyCommand(created.state, source, cashier, NOW).state;
  const retry = { ...source, id: crypto.randomUUID() };
  const result = applyCommand(state, retry, cashier, NOW);
  expect(result.result.code).toBe('SYNC_MATCHED');
  expect(business(result.state)).toEqual(business(state));
});
it('un intento antiguo malformado permanece en revisión sin bloquear la comprobación', () => {
  const { state, sale } = paid();
  for (const lines of [[null], 'inválido', [{ quantity: 1 }]]) {
    const source = cmd('update_order', { orderId: sale.id, expectedVersion: 0, lines });
    review(state, source);
    expect(compareRecordedOrder(state, source, sale.id).matches).toBe(false);
  }
  const result = run(
    state,
    'v4',
    { action: 'sync_check', requestIds: state.requests.map((r) => r.id) },
    admin,
  );
  expect(result.state.requests.every((r) => r.status === 'pending')).toBe(true);
  expect(business(result.state)).toEqual(business(state));
});
it.each(['customerName', 'additions'])('no cierra una edición anterior cuyo %s nunca se guardó', (field) => {
  const { state, sale } = paid();
  const root = cmd(
    'update_order',
    {
      orderId: sale.id,
      expectedVersion: 1,
      [field]: field === 'customerName' ? 'Otro cliente' : [{ id: 'cintas', quantity: 1 }],
      lines: sale.lines.map((line) => ({ ...line, quantity: 2 })),
    },
    cashier,
    { sequence: 1 },
  );
  review(state, root);
  const final = cmd(
    'update_order',
    { orderId: sale.id, expectedVersion: 2, syncAfterConflict: root.id, lines: sale.lines },
    cashier,
    { sequence: 2 },
  );
  const result = applyCommand(state, final, cashier, NOW);
  expect(result.result.code).toBe('SYNC_MATCHED');
  expect(result.state.requests[0].status).toBe('pending');
  expect(business(result.state)).toEqual(business(state));
});
