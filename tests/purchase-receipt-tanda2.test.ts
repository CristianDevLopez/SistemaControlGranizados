import { expect, test } from 'vitest';
import { applyCommand, closingExpectedCash, locationBalance, stockBalances } from '../src/domain/engine.ts';
import {
  expenseStockChanges,
  planExpenseCorrection,
  purchaseAdjustedCount,
  purchaseLineAmount,
  purchaseReversalPreview,
} from '../src/domain/expense-correction.ts';
import { expenseMatchesStatus } from '../src/domain/expense-payment.ts';
import { moneyBalances } from '../src/domain/financial-month.ts';
import { pendingReceiptReviews, receiptReviewLabel } from '../src/domain/receipt-review.ts';
import { adminRequests } from '../src/domain/requests.ts';
import { reviewInbox } from '../src/domain/review-inbox.ts';
import type { CommandType, Count, State } from '../src/domain/types.ts';
import { remainingShipmentQuantity } from '../src/domain/v4-runtime.ts';
import { admin, cashier, cmd, fixture, ids, other } from './support/fixture.ts';

const purchaseAt = '2026-12-01T17:00:00.000Z';
const firstAt = '2026-12-04T17:00:00.000Z';
const secondAt = '2026-12-06T17:00:00.000Z';
const reviewAt = '2026-12-08T17:00:00.000Z';
const mango = 'sealed_bag:' + ids.flavor;

function setup() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.shifts[0].openedAt = '2026-12-01T14:00:00.000Z';
  state.shifts[0].requestedAt = state.shifts[0].openedAt;
  return state;
}

function act(
  state: State,
  type: CommandType,
  payload: Record<string, unknown>,
  actor = admin,
  at = reviewAt,
) {
  return applyCommand(state, cmd(type, payload, actor, { at }), actor, at).state;
}

function buy(state: State, overrides: Record<string, unknown> = {}, actor = admin) {
  return act(
    state,
    'create_shipment',
    {
      from: 'Medellín',
      supplier: 'Proveedor ficticio',
      notes: 'Compra de ejemplo',
      items: [{ article: mango, quantity: 10, unitCost: 10000 }],
      paidWith: 'treasury',
      locationId: ids.location,
      ...overrides,
    },
    actor,
    purchaseAt,
  );
}

function receive(state: State, good: number, at = firstAt, actor = admin, extra = {}) {
  return act(
    state,
    'v4',
    {
      action: 'receive',
      shipmentId: state.shipments[0].id,
      lines: { [mango]: { good, missing: 'later' } },
      ...extra,
    },
    actor,
    at,
  );
}

test('E-01: anula el envío en tránsito y protege la recepción parcial', () => {
  const purchase = buy(setup());
  const expenseId = purchase.expenses[0].id;
  const reject = cmd('approve_expense', { expenseId, approve: false }, other, { at: reviewAt });
  const rejected = applyCommand(purchase, reject, other, reviewAt).state;
  expect(rejected.shipments[0].status).toBe('voided');
  expect(rejected.expenses[0].status).toBe('rejected');
  expect(adminRequests(rejected).some((entry) => entry.source === 'shipment')).toBe(false);
  expect(rejected.stock).toEqual(purchase.stock);
  expect(rejected.requests).toEqual(purchase.requests);
  expect(applyCommand(rejected, reject, other, reviewAt).state).toEqual(rejected);
  const partial = receive(purchase, 7);
  expect(() => applyCommand(partial, reject, other, reviewAt)).toThrow(/Resuelve las recepciones/);
  expect(partial.shipments[0].status).toBe('partial');
  expect(partial.expenses[0].status).toBe('pending');
  expect(stockBalances(partial)[mango]).toBe(7);
  expect(remainingShipmentQuantity(partial, partial.shipments[0], mango)).toBe(3);
});

test.each([0, -2])('E-16: muestra el reverso real con ajuste de conteo de %s paquetes', (adjustment) => {
  const initial = setup();
  initial.settings[0].expenseLimit = 21000;
  initial.shifts[0].base = 100000;
  const article = 'package:' + initial.sizes[0].id;
  const bought = buy(
    initial,
    {
      from: 'Tarazá',
      alreadyHere: true,
      paidWith: 'cash',
      locationId: undefined,
      items: [{ article, quantity: 2, unitCost: 10500 }],
    },
    cashier,
  );
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'closing',
    shiftId: ids.shift,
    by: cashier.id,
    at: firstAt,
    items: { [article]: 0 },
    notes: '',
  };
  if (adjustment) {
    const id = crypto.randomUUID();
    bought.counts.push(count);
    bought.stock.push({
      id,
      eventId: id,
      article,
      quantity: adjustment,
      at: count.at,
      by: admin.id,
      reason: 'closing_adjustment',
      referenceId: count.id,
    });
  }
  const preview = purchaseReversalPreview(bought, bought.shipments[0], reviewAt);
  expect(preview).toEqual({
    impacts: [{ article, before: 2 + adjustment, after: 0 }],
    compensated: adjustment !== 0,
  });
  expect(closingExpectedCash(bought, bought.shifts[0], count)).toBe(79000);
  const command = cmd('approve_expense', { expenseId: bought.expenses[0].id, approve: false }, other, {
    at: reviewAt,
  });
  const rejected = applyCommand(bought, command, other, reviewAt).state;
  expect(stockBalances(rejected)[article]).toBe(preview.impacts[0].after);
  expect(closingExpectedCash(rejected, rejected.shifts[0], count)).toBe(100000);
  expect(applyCommand(rejected, command, other, reviewAt).state).toEqual(rejected);
});

test.each([false, true])(
  'E-02: compensar un sobrante requiere la decisión explícita %s',
  (undoAdjustment) => {
    const purchase = buy(setup(), { items: [{ article: mango, quantity: 1, unitCost: 10000 }] });
    const id = crypto.randomUUID();
    purchase.stock.push({
      id,
      eventId: id,
      article: mango,
      quantity: 1,
      at: firstAt,
      by: admin.id,
      reason: 'closing_adjustment',
      referenceId: ids.shift,
    });
    const state = receive(purchase, 1, secondAt, admin, undoAdjustment ? { undoAdjustment } : {});
    expect(stockBalances(state)[mango]).toBe(undoAdjustment ? 1 : 2);
    expect(state.stock.filter((row) => row.adjustmentId === id).map((row) => row.quantity)).toEqual(
      undoAdjustment ? [-1] : [],
    );
  },
);

test('E-03: la fecha previa al conteo conserva los cuatro cierres anteriores; la fecha explícita los cambia', () => {
  const initial = buy(setup(), { items: [{ article: mango, quantity: 1, unitCost: 10000 }] });
  const shift = initial.shifts[0];
  shift.status = 'closed';
  shift.closedAt = secondAt;
  initial.counts = Array.from({ length: 5 }, (_, index) => ({
    id: crypto.randomUUID(),
    kind: 'closing',
    at: `2026-12-0${index + 2}T17:00:00.000Z`,
    by: cashier.id,
    shiftId: shift.id,
    items: { [mango]: 1 },
    expectedItems: { [mango]: 0 },
    differences: { [mango]: 1 },
    notes: '',
  }));
  const target = initial.counts.at(-1)!;
  shift.closingCountId = target.id;
  const payload = {
    action: 'receive_before_closing',
    shiftId: shift.id,
    shipmentId: initial.shipments[0].id,
    article: mango,
  };
  const defaultDate = act(initial, 'v4', payload);
  expect(defaultDate.receipts[0].at).toBe('2026-12-06T16:59:59.999Z');
  expect(
    initial.counts.map((count) => purchaseAdjustedCount(defaultDate, count).differences?.[mango]),
  ).toEqual([1, 1, 1, 1, 0]);
  const earlier = act(initial, 'v4', { ...payload, effectiveAt: purchaseAt });
  expect(initial.counts.map((count) => purchaseAdjustedCount(earlier, count).differences?.[mango])).toEqual([
    0, 0, 0, 0, 0,
  ]);
});

test('E-04/B-01: compras inmediatas se revisan solas y solo una recepción diferida completa genera aviso', () => {
  const initial = setup();
  initial.settings[0].expenseLimit = 200000;
  const local = buy(initial, { from: 'Tarazá', alreadyHere: true });
  const fromCashier = buy(
    initial,
    { from: 'Tarazá', alreadyHere: true, paidWith: 'cash', locationId: undefined },
    cashier,
  );
  for (const state of [local, fromCashier]) {
    expect(state.receipts[0].autoReviewed?.notes).toBe('Revisada sola: sin novedades');
    expect(pendingReceiptReviews(state)).toEqual([]);
    expect(state.notifications.some((note) => note.type === 'recepcion_completa')).toBe(false);
    const legacy = state.receipts[0];
    delete legacy.autoReviewed;
    expect(receiptReviewLabel(legacy)).toBe('Revisada sola: sin novedades');
    expect(pendingReceiptReviews(state)).toEqual([]);
  }
  const rejected = act(
    fromCashier,
    'approve_expense',
    { expenseId: fromCashier.expenses[0].id, approve: false },
    other,
  );
  expect(adminRequests(rejected).some((entry) => entry.pending)).toBe(false);

  const partial = receive(buy(initial), 7);
  const receipt = partial.receipts[0];
  expect(partial.notifications.some((note) => note.type === 'recepcion_completa')).toBe(false);
  const createInbox = (state: State, actor = other) =>
    reviewInbox(state, actor, [admin, other], adminRequests(state));
  expect(createInbox(partial).actionable.some((task) => task.entry.source === 'receipt')).toBe(true);
  expect(createInbox(partial, admin).actionable.some((task) => task.entry.source === 'receipt')).toBe(false);
  const reviewed = act(
    partial,
    'v4',
    {
      action: 'review_receipt',
      receiptId: receipt.id,
      article: mango,
      notes: 'Pendiente la próxima entrega.',
    },
    other,
  );
  expect(pendingReceiptReviews(reviewed)).toEqual([]);
  expect(reviewed.shipments[0].status).toBe('partial');
  expect(reviewed.requests.some((item) => item.merma)).toBe(false);
  const completed = receive(reviewed, 3, secondAt, other);
  expect(
    completed.notifications.filter((note) => note.type === 'recepcion_completa').map((note) => note.text),
  ).toEqual(['Mercancía recibida completa']);
});

test.each([false, true])(
  'E-08: aumenta de 10 a 12 conservando las dos tandas; llegada confirmada=%s',
  (additionalItemsReceived) => {
    let state = receive(receive(buy(setup()), 5), 5, secondAt);
    const shipmentId = state.shipments[0].id;
    const correction = (quantity: number, version: number, confirmed: boolean) => ({
      action: 'correct_expense',
      operation: 'edit',
      expenseId: state.expenses[0].id,
      version,
      reason: 'Cantidad real de la compra',
      items: [{ article: mango, quantity, unitCost: 10000 }],
      amount: quantity * 10000,
      additionalItemsReceived: confirmed,
    });
    const applyCorrection = (payload: ReturnType<typeof correction>) => {
      const request = applyCommand(state, cmd('v4', payload, admin, { at: reviewAt }), admin, reviewAt);
      const vote = cmd(
        'resolve_change',
        {
          requestId: request.result.referenceId,
          approve: true,
          inventoryTiming: 'original',
          expenseCountEffects: [],
        },
        other,
        { at: reviewAt },
      );
      state = applyCommand(request.state, vote, other, reviewAt).state;
      expect(applyCommand(state, vote, other, reviewAt).state).toEqual(state);
    };
    const payload = correction(12, 0, additionalItemsReceived);
    const preview = planExpenseCorrection(state, payload, reviewAt);
    const expected = additionalItemsReceived ? 0 : 2;
    expect(remainingShipmentQuantity(state, preview.nextPurchase!, mango)).toBe(expected);
    expect(expenseStockChanges(preview, 'original').map(({ quantity, at }) => [quantity, at])).toEqual(
      additionalItemsReceived
        ? [
            [1, firstAt],
            [1, secondAt],
          ]
        : [],
    );
    applyCorrection(payload);
    expect(remainingShipmentQuantity(state, state.shipments[0], mango)).toBe(expected);
    expect(state.shipments[0].status).toBe(additionalItemsReceived ? 'received' : 'partial');
    expect(stockBalances(state)[mango]).toBe(additionalItemsReceived ? 12 : 10);
    applyCorrection(correction(13, 1, false));
    expect(state.shipments[0].id).toBe(shipmentId);
    expect(remainingShipmentQuantity(state, state.shipments[0], mango)).toBe(expected + 1);
    expect(stockBalances(state, firstAt)[mango]).toBe(additionalItemsReceived ? 6 : 5);
    expect(stockBalances(state, secondAt)[mango]).toBe(additionalItemsReceived ? 12 : 10);
    state = receive(state, expected + 1, reviewAt);
    expect(state.shipments[0].status).toBe('received');
    expect(stockBalances(state)[mango]).toBe(13);
  },
);

test('E-09: el importe de las bolsas se pondera por la cantidad editada y el total es exacto', () => {
  const cup = 'package:' + setup().sizes[0].id;
  const items = [
    { article: mango, quantity: 5, unitCost: 10000 },
    { article: cup, quantity: 1, unitCost: 10000 },
  ];
  const state = buy(setup(), { items });
  const plan = planExpenseCorrection(
    state,
    {
      operation: 'edit',
      expenseId: state.expenses[0].id,
      version: 0,
      reason: 'Cantidad real',
      amount: 105000,
      items: [{ ...items[0], quantity: 10 }, items[1]],
    },
    reviewAt,
  );
  expect(plan.nextPurchase?.items.map(purchaseLineAmount)).toEqual([95455, 9545]);
});

test('B-11: valida al custodio, registra el débito una vez y permite devolver el pago sin sacar mercancía', () => {
  const state = setup();
  state.locations[0].openingBalance = 200000;
  const received = buy(state, { from: 'Tarazá', alreadyHere: true, paymentMode: 'other' }, other);
  const expenseId = received.expenses[0].id;
  const confirm = cmd('approve_expense', { expenseId, paymentAction: 'confirm' }, admin, { at: reviewAt });
  expect(locationBalance(received, ids.location)).toBe(200000);
  expect(() => act(received, 'approve_expense', { expenseId, approve: true }, admin)).toThrow(
    /distinto del custodio/,
  );
  expect(() => act(received, 'approve_expense', { expenseId, paymentAction: 'confirm' }, other)).toThrow(
    /corresponde a otro/,
  );
  const confirmed = applyCommand(received, confirm, admin, reviewAt).state;
  expect(confirmed.expenses[0]).toMatchObject({ payment: { status: 'paid' }, status: 'pending' });
  expect(locationBalance(confirmed, ids.location)).toBe(100000);
  expect(applyCommand(confirmed, confirm, admin, reviewAt).state).toEqual(confirmed);
  expect(
    locationBalance(act(confirmed, 'approve_expense', { expenseId, approve: true }, other), ids.location),
  ).toBe(100000);
  expect(() => act(received, 'approve_expense', { expenseId, paymentAction: 'decline' }, admin)).toThrow(
    /Motivo/,
  );
  const returned = act(
    received,
    'approve_expense',
    { expenseId, paymentAction: 'decline', notes: 'No salió de Nequi.' },
    admin,
  );
  expect(returned.expenses[0].payment).toMatchObject({ status: 'unpaid', note: 'No salió de Nequi.' });
  expect(expenseMatchesStatus(returned.expenses[0], 'unpaid')).toBe(true);
  expect(expenseMatchesStatus(confirmed.expenses[0], 'unpaid')).toBe(false);
  expect(locationBalance(returned, ids.location)).toBe(200000);
  expect(stockBalances(returned)[mango]).toBe(10);
  expect(
    reviewInbox(returned, other, [admin, other], adminRequests(returned)).actionable.find(
      (task) => task.entry.source === 'expense',
    )?.title,
  ).toBe('Registrar pago');
  const own = act(state, 'expense', {
    source: 'treasury',
    paymentMode: 'own',
    locationId: ids.location,
    amount: 20000,
    category: 'Arriendo',
    supplier: 'Arrendador',
    notes: 'Recibo',
  });
  expect(own.expenses[0].payment?.status).toBe('paid');
  expect(locationBalance(own, ids.location)).toBe(180000);
  const unpaid = act(state, 'expense', {
    paymentMode: 'unpaid',
    amount: 20000,
    category: 'Arriendo',
    supplier: 'Arrendador',
    notes: 'Factura',
  });
  expect(unpaid.expenses[0].payment?.status).toBe('unpaid');
  expect(locationBalance(unpaid, ids.location)).toBe(200000);
  expect(expenseMatchesStatus(unpaid.expenses[0], 'unpaid')).toBe(true);
  expect(expenseMatchesStatus({ ...unpaid.expenses[0], status: 'approved' }, 'unpaid')).toBe(true);
  expect(expenseMatchesStatus({ ...unpaid.expenses[0], status: 'rejected' }, 'unpaid')).toBe(false);
});

test.each(['register', 'confirm'])(
  'B-11: %s aplica el pago al mes en el que se registra',
  (paymentAction) => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    state.locations[0].openingBalance = 200000;
    const createdAt = '2026-10-30T16:00:00.000Z';
    const paidAt = '2026-11-02T16:00:00.000Z';
    const now = new Date(paidAt);
    const pending = act(
      state,
      'expense',
      {
        paymentMode: paymentAction === 'confirm' ? 'other' : 'unpaid',
        source: 'treasury',
        ...(paymentAction === 'confirm' && { locationId: ids.location }),
        category: 'Arriendo',
        supplier: 'Arrendador',
        notes: 'Cuenta pendiente',
        amount: 20000,
      },
      paymentAction === 'confirm' ? other : admin,
      createdAt,
    );
    const command = cmd(
      'approve_expense',
      {
        expenseId: pending.expenses[0].id,
        paymentAction,
        ...(paymentAction === 'register' && {
          paymentMode: 'own',
          source: 'treasury',
          locationId: ids.location,
        }),
      },
      admin,
      { at: createdAt },
    );
    const paid = applyCommand(pending, command, admin, paidAt).state;
    expect(paid.expenses[0].payment?.confirmedAt).toBe(paidAt);
    expect(moneyBalances(paid, '2026-10', now).accounts[0].amount).toBe(200000);
    expect(moneyBalances(paid, '2026-11', now).accounts[0].amount).toBe(180000);
    expect(locationBalance(applyCommand(paid, command, admin, paidAt).state, ids.location)).toBe(180000);

    const immediate = act(
      state,
      'expense',
      {
        paymentMode: 'own',
        source: 'treasury',
        locationId: ids.location,
        category: 'Arriendo',
        supplier: 'Arrendador',
        notes: 'Pago inmediato',
        amount: 20000,
      },
      admin,
      createdAt,
    );
    expect(immediate.expenses[0].payment?.confirmedAt).toBe(createdAt);
    expect(moneyBalances(immediate, '2026-10', now).accounts[0].amount).toBe(180000);
  },
);

test('B-12/B-13: enlaza proveedor conservando el nombre, el detalle propio y el respaldo', () => {
  const newId = crypto.randomUUID();
  const created = act(setup(), 'v4', {
    action: 'purchase_configure',
    section: 'supplier',
    newId,
    name: 'Tienda E2E',
    city: 'Tarazá',
    categories: ['Vasos y desechables', 'Mantenimiento'],
    phone: '+57 123',
    active: true,
  });
  const expense = {
    source: 'treasury',
    paymentMode: 'unpaid',
    amount: 20000,
    category: 'Otros',
    supplierId: newId,
    formVersion: 2,
    nature: 'Gasto',
    behavior: 'Variable',
    notes: 'Comprobante',
    description: 'Ajuste de puerta',
  };
  expect(() => act(created, 'expense', { ...expense, description: '' })).toThrow(/Describe el gasto/);
  expect(() => act(created, 'expense', { ...expense, supplierId: undefined })).toThrow(
    /proveedor del catálogo/,
  );
  const state = act(created, 'expense', expense);
  expect(state.expenses[0]).toMatchObject({
    supplierId: newId,
    supplier: 'Tienda E2E',
    description: 'Ajuste de puerta',
    notes: 'Comprobante',
  });
  expect(buy(created, { supplierId: newId, formVersion: 2 }).shipments[0]).toMatchObject({
    supplierId: newId,
    supplier: 'Tienda E2E',
  });
});
