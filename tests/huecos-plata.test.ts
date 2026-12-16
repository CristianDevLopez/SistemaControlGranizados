import { expect, it } from 'vitest';
import { finishV4 } from '../src/domain/v4-runtime.ts';
import { cashExpected, closingPreview, countArticles, visibleClosingPreview } from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { State } from '../src/domain/types.ts';
import { currentPayments } from '../src/domain/payment-methods.ts';
import { admin, cashier, cmd, fixture, ids, NOW, order, other, run } from './support/fixture.ts';

// Tres huecos de plata encontrados en el mapa del núcleo (14-dic).

function ready() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  return state;
}

function closeWithCash(state: State, cash: (expected: number) => number) {
  const preview = closingPreview(state, ids.shift);
  return run(state, 'count', {
    kind: 'closing',
    shiftId: ids.shift,
    cash: cash(preview.expectedCash),
    retained: cash(preview.expectedCash),
    payments: preview.expectedPayments,
    preview,
    items: Object.fromEntries(
      countArticles(state, 'closing', state.shifts[0]).map((a) => [
        a.id,
        Math.max(0, preview.expectedItems[a.id] ?? 0),
      ]),
    ),
  }).state;
}

const cashLosses = (state: State) => state.requests.filter((r) => r.merma?.article === 'cash');

it('Hueco 1: «Cambiar medio de pago» en la revisión del cierre queda pendiente de otro admin', () => {
  const created = order(ready());
  let state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  const total = state.orders[0].total;
  // El cliente pagó por transferencia, pero quedó como efectivo: el conteo sale corto en ese valor.
  state = closeWithCash(state, (expected) => expected - total);
  const correction = {
    kind: 'payment',
    orderId: created.order.id,
    method: 'transfer',
    accountId: ids.location,
    verified: true,
    notes: 'El cliente pagó por transferencia',
  };
  const staged = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: true,
      notes: 'Era transferencia',
      corrections: [correction],
    },
    other,
  );
  expect(staged.result.message).toBe('Enviado a otro admin. El cierre se confirma cuando lo apruebe.');
  expect(staged.state.shifts[0].closingReview?.status).toBe('pending');
  expect(staged.state.payments.find((p) => p.orderId === created.order.id)?.method ?? 'cash').toBe('cash');
  // Quien propuso no lo aprueba; otro admin sí.
  const proposalId = staged.state.shifts[0].v4Reviews!.at(-1)!.id;
  const resolve = {
    action: 'closing_resolve',
    shiftId: ids.shift,
    proposalId,
    approve: true,
    notes: 'Visto',
  };
  expect(() => run(staged.state, 'v4', resolve, other)).toThrow(/Otro administrador/);
  const approved = run(staged.state, 'v4', resolve, admin).state;
  expect(approved.shifts[0].closingReview?.status).toBe('approved');
  // El pago original no se modifica: queda compensado y se registra el pago corregido.
  const original = state.payments.find((p) => p.orderId === created.order.id)!;
  expect(approved.payments.find((p) => p.id === original.id)).toEqual(original);
  expect(
    currentPayments(approved.payments.filter((p) => p.orderId === created.order.id)).map((p) => [
      p.method,
      p.amount,
      p.correctsId,
    ]),
  ).toEqual([['transfer', total, original.id]]);
  expect(cashLosses(approved)).toHaveLength(0);
});

it('Hueco 2: «Confirmar sin ajustar inventario» registra el faltante de efectivo de una vez', () => {
  let state = closeWithCash(ready(), (expected) => expected - 1000);
  state = run(
    state,
    'v4',
    { action: 'closing_proposal', shiftId: ids.shift, adjust: false, notes: 'Verificar en la apertura' },
    other,
  ).state;
  expect(state.shifts[0].closingReview?.inventoryVerification?.status).toBe('pending');
  expect(cashLosses(state).map((r) => [r.merma!.type, r.merma!.quantity])).toEqual([['Efectivo', 1000]]);
});

it.each([
  [0, 1000],
  [1000, 0],
])(
  'Hueco 2: la verificación de la apertura recalcula el faltante sin duplicarlo (sobrante en la apertura: %s)',
  (openingSurplus, finalLoss) => {
    let state = closeWithCash(ready(), (expected) => expected - 1000);
    state = run(
      state,
      'v4',
      { action: 'closing_proposal', shiftId: ids.shift, adjust: false, notes: 'Verificar en la apertura' },
      other,
    ).state;
    const before = structuredClone(state);
    const openingId = crypto.randomUUID();
    state.counts.push({
      id: openingId,
      kind: 'opening',
      by: cashier.id,
      at: NOW,
      items: {},
      expectedItems: {},
      differences: {},
      cash: 19000 + openingSurplus,
      expectedCash: 19000,
      difference: openingSurplus,
      notes: '',
    });
    state.shifts[0].closingReview!.inventoryVerification = { status: 'verified', countId: openingId };
    finishV4(before, state, cmd('review_blind_opening', {}, admin), admin, NOW);
    const losses = cashLosses(state);
    expect(losses).toHaveLength(1);
    expect(losses[0].merma!.quantity).toBe(finalLoss);
    expect(losses[0].merma!.superseded).toBe(finalLoss === 0);
    // Una segunda pasada no vuelve a contarlo.
    finishV4(structuredClone(state), state, cmd('review_blind_opening', {}, admin), admin, NOW);
    expect(cashLosses(state)).toHaveLength(1);
  },
);

it('Hueco 3: un gasto pagado de la caja y pendiente de aprobar no se resta dos veces en el cierre', () => {
  let state = ready();
  // Pasa cuando un admin hace de cajero y registra un gasto que pagó con plata de la caja del turno («Lo pagué yo»): ya salió del cajón,
  // pero sigue pendiente de que otro admin lo apruebe.
  state.shifts[0].cashierId = admin.id;
  state = run(
    state,
    'expense',
    {
      source: 'cash',
      paymentMode: 'own',
      amount: 3000,
      category: 'Cargue y descargue',
      evidenceId: ids.photo,
      supplier: 'Tienda',
      notes: 'Hielo',
    },
    admin,
  ).state;
  const expense = state.expenses.at(-1)!;
  expect(expense.status).toBe('pending');
  const inDrawer = cashExpected(state, ids.shift);
  expect(inDrawer).toBe(state.shifts[0].base - 3000);
  expect(visibleClosingPreview(state, state.shifts[0]).expectedCash).toBe(inDrawer);
});

it.each([
  [0, 1000, 'lost', false],
  [1000, 0, 'reconciled', true],
])(
  'Hueco 2: un faltante cerrado como pérdida sigue como pérdida si la apertura lo confirma (sobrante en la apertura: %s)',
  (openingSurplus, finalLoss, finalState, superseded) => {
    let state = closeWithCash(ready(), (expected) => expected - 1000);
    state = run(
      state,
      'v4',
      {
        action: 'closing_proposal',
        shiftId: ids.shift,
        adjust: false,
        notes: 'No apareció',
        recoverable: { cash: false },
      },
      other,
    ).state;
    expect(cashLosses(state).map((r) => [r.merma!.quantity, r.merma!.state])).toEqual([[1000, 'lost']]);
    const before = structuredClone(state);
    const openingId = crypto.randomUUID();
    state.counts.push({
      id: openingId,
      kind: 'opening',
      by: cashier.id,
      at: NOW,
      items: {},
      expectedItems: {},
      differences: {},
      cash: 19000 + openingSurplus,
      expectedCash: 19000,
      difference: openingSurplus,
      notes: '',
    });
    state.shifts[0].closingReview!.inventoryVerification = { status: 'verified', countId: openingId };
    finishV4(before, state, cmd('review_blind_opening', {}, admin), admin, NOW);
    const losses = cashLosses(state);
    expect(losses).toHaveLength(1);
    expect(losses[0].merma!.quantity).toBe(finalLoss);
    expect(losses[0].merma!.state).toBe(finalState);
    expect(losses[0].merma!.superseded).toBe(superseded);
  },
);
