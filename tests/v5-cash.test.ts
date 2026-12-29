import { finishV4 } from '../src/domain/v4-runtime.ts';
import { expect, it } from 'vitest';
import {
  cashExpected,
  redactState,
  stockBalances,
  closingPreview,
  countArticles,
} from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import { fixture, order, run, cmd, admin, cashier, other, ids, NOW } from './support/fixture.ts';

function ready() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  return state;
}
it('aprueba una anulación con reversión del pago y todos los componentes una sola vez', () => {
  const created = order(ready());
  let state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  const amount = state.orders[0].total;
  expect(cashExpected(state, ids.shift)).toBe(20000 + amount);
  state = run(state, 'request_void', {
    voidReason: 'Otro',
    orderId: created.order.id,
    notes: 'Error al digitar',
    evidenceId: ids.photo,
  }).state;
  const payload = { requestId: state.requests.at(-1)!.id, approve: true };
  const approved = run(state, 'resolve_request', payload, admin);
  expect(cashExpected(approved.state, ids.shift)).toBe(20000);
  expect(approved.state.orders[0].resolvedAt).toBeDefined();
  expect(stockBalances(approved.state)['supply:minichicles']).toBe(0);
  expect(approved.state.payments.at(-1)).toMatchObject({
    amount: -amount,
    shiftId: ids.shift,
    reversesId: approved.state.payments[0].id,
    at: approved.state.payments[0].at,
  });
  expect(() => run(approved.state, 'resolve_request', payload, admin)).toThrow();
});
it('conserva el efectivo del conteo al receptor de un traslado pendiente', () => {
  const state = ready();
  const countId = crypto.randomUUID();
  state.shifts[0].closingFlow = {
    versions: [{ at: NOW, countId, transferId: 'transfer', retained: 20000, sent: 10000 }],
  } as (typeof state.shifts)[0]['closingFlow'];
  state.counts.push({
    id: countId,
    shiftId: ids.shift,
    kind: 'closing',
    by: cashier.id,
    at: NOW,
    cash: 30000,
    expectedCash: 30000,
    difference: 0,
    items: {},
    differences: {},
    notes: '',
  });
  state.transfers.push({
    id: 'transfer',
    recipientId: admin.id,
    status: 'in_transit',
    amount: 10000,
  } as (typeof state.transfers)[number]);
  const view = redactState(state, admin);
  expect(view.counts[0].cash).toBe(30000);
  expect(view.transfers[0]).toMatchObject({ amount: 0, blindReceipt: true });
});
it('confirmar sin ajustar aplaza la merma y el consumo de componentes', () => {
  let state = ready();
  const cup = 'cup:' + state.sizes[0].id;
  state.stock.push({
    id: crypto.randomUUID(),
    article: cup,
    quantity: 10,
    at: NOW,
    by: admin.id,
    referenceId: ids.shift,
    eventId: crypto.randomUUID(),
    reason: 'initial',
  });
  const preview = closingPreview(state, ids.shift);
  state = run(state, 'count', {
    kind: 'closing',
    shiftId: ids.shift,
    cash: preview.expectedCash,
    retained: preview.expectedCash,
    payments: preview.expectedPayments,
    preview,
    items: Object.fromEntries(
      countArticles(state, 'closing', state.shifts[0]).map((a) => [
        a.id,
        (preview.expectedItems[a.id] ?? 0) - (a.id === cup ? 1 : 0),
      ]),
    ),
  }).state;
  const before = stockBalances(state);
  state = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: false,
      notes: 'Verificar físicamente en la apertura',
    },
    other,
  ).state;
  expect(state.requests.filter((r) => r.merma)).toHaveLength(0);
  expect(stockBalances(state)).toEqual(before);
  expect(state.shifts[0].closingReview?.inventoryVerification?.status).toBe('pending');
});

it('una anulación tardía recalcula el esperado del turno original conservando su conteo', () => {
  const created = order(ready());
  let state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  state = run(state, 'request_void', {
    voidReason: 'Otro',
    orderId: created.order.id,
    notes: 'Error al digitar',
    evidenceId: ids.photo,
  }).state;
  const request = state.requests.at(-1)!;
  const count = {
    id: crypto.randomUUID(),
    shiftId: ids.shift,
    kind: 'closing' as const,
    by: cashier.id,
    at: NOW,
    cash: 20000,
    expectedCash: cashExpected(state, ids.shift),
    difference: -state.orders[0].total,
    items: {},
    differences: {},
    notes: '',
  };
  state.counts.push(count);
  state.shifts[0].status = 'closed';
  state.shifts[0].closingCountId = count.id;
  const original = structuredClone(count);
  const closed = run(state, 'resolve_request', { requestId: request.id, approve: true }, admin).state;
  expect(closed.counts[0]).toEqual(original);
  expect(closed.shifts[0].cashCorrections?.at(-1)).toMatchObject({ expected: 20000, difference: 0 });
  expect(closed.payments.at(-1)?.shiftId).toBe(ids.shift);
});
it('el empleado no recibe agregados de efectivo antes de su primer conteo de cierre', () => {
  const created = order(ready());
  const state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  const view = redactState(state, cashier);
  expect(view.ownTurnSummary?.[0].expectedCash).toBeUndefined();
  expect(view.ownTurnSummary?.[0].cards?.some((card) => card.id === 'cash')).toBe(false);
  state.shifts[0].closingCountId = 'first-count';
  expect(redactState(state, cashier).ownTurnSummary?.[0].expectedCash).toBe(cashExpected(state, ids.shift));
});

it('registra y corrige un faltante de traslado antes de revisar el cierre, sin duplicarlo', () => {
  let state = ready();
  const transferId = crypto.randomUUID();
  state.transfers.push({
    id: transferId,
    from: 'cash:' + ids.shift,
    to: ids.location,
    by: cashier.id,
    recipientId: admin.id,
    amount: 2000,
    status: 'in_transit',
    at: NOW,
    shiftId: ids.shift,
    type: 'transfer',
    votes: [],
    notes: 'Entrega de efectivo',
  });
  state = run(state, 'confirm_transfer', { transferId, receivedAmount: 1000 }, admin).state;
  expect(state.shifts[0].handoffDifferences?.[transferId]).toBe(-1000);
  expect(state.requests.filter((r) => r.merma?.sourceId === transferId)).toHaveLength(1);
  expect(state.requests.find((r) => r.merma?.sourceId === transferId)?.merma).toMatchObject({
    type: 'Efectivo',
    quantity: 1000,
    shiftId: ids.shift,
  });
  state = run(
    state,
    'confirm_transfer',
    { transferId, receivedAmount: 1500, notes: 'Encontré otro billete' },
    admin,
  ).state;
  expect(state.requests.filter((r) => r.merma?.sourceId === transferId)).toHaveLength(1);
  expect(state.requests.find((r) => r.merma?.sourceId === transferId)?.merma?.quantity).toBe(500);
  expect(state.notifications.some((n) => n.text.includes('Encontré otro billete'))).toBe(true);
});

it.each([0, 1])('el arqueo posterior concilia una sola vez la merma con %s sobrantes', (surplus) => {
  let state = ready();
  const cup = 'cup:' + state.sizes[0].id;
  const countId = crypto.randomUUID();
  state.shifts[0].status = 'closed';
  state.shifts[0].closingCountId = countId;
  state.counts.push({
    id: countId,
    kind: 'closing',
    shiftId: ids.shift,
    by: cashier.id,
    at: NOW,
    cash: 19000,
    expectedCash: 20000,
    difference: -1000,
    items: { [cup]: 9 },
    expectedItems: { [cup]: 10 },
    differences: { [cup]: -1 },
    notes: '',
  });
  state = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: false,
      notes: 'Verificar en la siguiente apertura',
    },
    other,
  ).state;
  // El faltante de efectivo se registra al confirmar; el del inventario espera la verificación.
  expect(state.requests.filter((r) => r.merma).map((r) => [r.merma!.article, r.merma!.quantity])).toEqual([
    ['cash', 1000],
  ]);
  const before = structuredClone(state);
  const openingId = crypto.randomUUID();
  state.counts.push({
    id: openingId,
    kind: 'opening',
    by: cashier.id,
    at: NOW,
    items: { [cup]: 9 },
    expectedItems: { [cup]: 9 },
    differences: { [cup]: surplus },
    cash: surplus ? 20000 : 19000,
    expectedCash: 19000,
    difference: surplus ? 1000 : 0,
    notes: '',
  });
  state.shifts[0].closingReview!.inventoryVerification = { status: 'verified', countId: openingId };
  const command = cmd('review_blind_opening', {}, admin);
  finishV4(before, state, command, admin, NOW);
  expect(state.requests.filter((r) => r.merma?.article === cup)).toHaveLength(surplus ? 0 : 1);
  // Si la apertura encontró la plata, el faltante del cierre se recalcula a cero; no se duplica.
  expect(state.requests.filter((r) => r.merma?.article === 'cash')).toHaveLength(1);
  expect(state.requests.find((r) => r.merma?.article === 'cash')?.merma?.quantity).toBe(surplus ? 0 : 1000);
  const verified = structuredClone(state);
  finishV4(verified, state, cmd('review_blind_opening', {}, admin), admin, NOW);
  expect(state.requests.filter((r) => r.merma?.article === cup)).toHaveLength(surplus ? 0 : 1);
});
