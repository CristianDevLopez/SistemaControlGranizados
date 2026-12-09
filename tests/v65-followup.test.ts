import { expect, test } from 'vitest';
import {
  applyCommand,
  locationBalance,
  paymentsByMethod,
  stockBalances,
  visibleClosingArticles,
  visibleClosingPreview,
} from '../src/domain/engine.ts';
import {
  purchaseAdjustedCount,
  purchaseLineAmount,
  distributePurchaseAmount,
  expenseStockChanges,
  planExpenseCorrection,
} from '../src/domain/expense-correction.ts';
import { adminRequests } from '../src/domain/requests.ts';
import { reviewInbox } from '../src/domain/review-inbox.ts';
import { closingCupPackageHints, openingCupPackageHints } from '../src/domain/closing-hints.ts';
import { inventoryCountedAfter } from '../src/domain/turn-correction.ts';
import type { Count, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

const after = '2026-10-23T17:00:00.000Z';

function closed(state: State, count: Partial<Count> = {}) {
  const shift = state.shifts[0];
  const closing: Count = {
    id: crypto.randomUUID(),
    shiftId: shift.id,
    kind: 'closing',
    by: cashier.id,
    at: NOW,
    cash: 20000,
    expectedCash: 20000,
    difference: 0,
    items: {},
    differences: {},
    notes: '',
    ...count,
  };
  shift.status = 'closed';
  shift.closedAt = closing.at;
  shift.closingCountId = closing.id;
  shift.closingReview = { status: 'approved', countId: closing.id };
  state.counts.push(closing);
  return closing;
}

test.each([true, false])('A-01 verifica Nequi después del cierre, automático=%s', (automatic) => {
  let state = fixture();
  const count = closed(state);
  state.shifts[0].closingReview!.automatic = automatic;
  state.shifts[0].closingFlow = { versions: [{ at: NOW, countId: count.id, retained: 20000, sent: 0 }] };
  const paymentId = crypto.randomUUID();
  state.payments.push({
    id: paymentId,
    eventId: paymentId,
    orderId: crypto.randomUUID(),
    shiftId: ids.shift,
    cashierId: ids.cashier,
    amount: 12000,
    method: 'transfer',
    type: 'cash',
    accountId: ids.location,
    at: NOW,
  });
  const tasks = () => reviewInbox(state, admin, [admin, other], adminRequests(state)).actionable;
  expect(tasks().filter((item) => item.entry.source === 'sale_transfer')).toHaveLength(1);
  expect(locationBalance(state, ids.location)).toBe(12000);
  const mark = cmd(
    'review_shift',
    { shiftId: ids.shift, action: 'verify_transfer', paymentId, missing: true },
    other,
  );
  state = applyCommand(state, mark, other, after).state;
  state = applyCommand(state, mark, other, after).state;
  expect(tasks().some((item) => item.entry.source === 'sale_transfer')).toBe(false);
  expect(locationBalance(state, ids.location)).toBe(0);
  const losses = state.requests.filter((row) => row.merma?.paymentId === paymentId);
  expect(losses).toHaveLength(1);
  expect(losses[0].merma).toMatchObject({ quantity: 12000, shiftId: ids.shift });
  state = run(
    state,
    'v4',
    {
      action: 'reconcile',
      mermaId: losses[0].id,
      kind: 'money',
      amount: 12000,
      destination: ids.location,
      from: 'Cliente',
      notes: 'Pago recuperado',
    },
    other,
  ).state;
  expect(locationBalance(state, ids.location)).toBe(12000);
});

test.each([
  [100000, 0, 0],
  [80000, 0, 20000],
  [50000, -10000, 40000],
])('A-02 recalcula el faltante al rechazar $40.000 después de aprobar', (cash, difference, shortage) => {
  let state = fixture();
  state.shifts[0].base = 100000;
  const expense = crypto.randomUUID();
  state.expenses.push({
    id: expense,
    at: NOW,
    by: cashier.id,
    category: 'Insumos',
    amount: 40000,
    shiftId: ids.shift,
    source: 'cash',
    status: 'pending',
    supplier: 'Proveedor ficticio',
    notes: 'Registro ficticio',
  });
  const count = closed(state, { cash, expectedCash: cash - difference, difference });
  state = run(state, 'approve_expense', { expenseId: expense, approve: false }, other).state;
  expect(state.counts[0]).toEqual(count);
  expect(state.shifts[0].cashCorrections?.at(-1)?.difference).toBe(cash - 100000);
  expect(state.requests.find((row) => row.merma?.sourceId === expense)?.merma?.quantity ?? 0).toBe(shortage);
});

test('A-05 y A-41 registran la compra local y su salida, y bloquean la aprobación hasta resolver', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].expenseLimit = 50000;
  state.shifts[0].base = 100000;
  state.shifts[0].closingCountMode = 'cash';
  const pack = 'package:' + state.sizes[0].id;
  const purchase = {
    alreadyHere: true,
    from: 'Tarazá',
    paidWith: 'cash',
    supplier: 'Tienda ficticia',
    notes: 'Compra de prueba',
    items: [{ article: pack, quantity: 2, unitCost: 20000 }],
  };
  expect(() => run(state, 'create_shipment', { ...purchase, from: 'Medellín' }, cashier)).toThrow(/Tarazá/);
  state = run(state, 'create_shipment', purchase, cashier).state;
  expect(stockBalances(state)[pack]).toBe(2);
  expect(state.receipts).toHaveLength(1);
  expect(state.shipments[0].status).toBe('received');
  expect(visibleClosingPreview(state, state.shifts[0]).expectedCash).toBe(60000);
  const count = run(state, 'submit_blind_count', {
    shiftId: ids.shift,
    kind: 'closing',
    attempt: 1,
    blind: true,
    closingCountMode: 'cash',
    cash: 60000,
    items: Object.fromEntries(
      visibleClosingArticles(state, state.shifts[0]).map(({ id }) => [id, stockBalances(state)[id] ?? 0]),
    ),
    checklist: (state.settings[0].closingChecklist ?? []).map(() => true),
  });
  const totals = paymentsByMethod(count.state, ids.shift);
  state = run(count.state, 'submit_closing', {
    shiftId: ids.shift,
    countId: count.result.referenceId,
    retained: 60000,
    sent: 0,
    verified: true,
    cashTotal: totals.cash,
    transferTotal: totals.transfer,
  }).state;
  expect(state.shifts[0].closingReview?.status).toBe('pending');
  expect(() =>
    run(
      state,
      'v4',
      {
        action: 'closing_proposal',
        shiftId: ids.shift,
        notes: 'Revisión de cierre',
      },
      other,
    ),
  ).toThrow(/gastos en efectivo pendientes/);
  state = run(state, 'approve_expense', { expenseId: state.expenses[0].id, approve: false }, other).state;
  expect(stockBalances(state)[pack]).toBe(0);
  expect(state.requests.some((item) => item.merma)).toBe(false);
  state = run(
    state,
    'v4',
    { action: 'closing_proposal', shiftId: ids.shift, notes: 'Revisión de cierre' },
    other,
  ).state;
  expect(state.requests.find((item) => item.merma?.article === 'cash')?.merma?.quantity).toBe(40000);
});

test.each([false, true])('A-05 cuadra la recepción retroactiva con ajuste anterior=%s', (adjusted) => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const article = 'package:' + state.sizes[0].id;
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    referenceId: ids.shift,
    article,
    quantity: 4,
    at: '2026-10-23T15:00:00.000Z',
    reason: 'fixture',
    by: admin.id,
  });
  const purchaseAt = '2026-10-23T15:30:00.000Z';
  state = applyCommand(
    state,
    cmd(
      'create_shipment',
      {
        from: 'Tarazá',
        supplier: 'Prueba',
        items: [{ article, quantity: 2, unitCost: 10500 }],
      },
      admin,
      { at: purchaseAt },
    ),
    admin,
    purchaseAt,
  ).state;
  const count = closed(state, {
    items: { [article]: 6 },
    expectedItems: { [article]: 4 },
    differences: { [article]: 2 },
  });
  if (adjusted)
    state.stock.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      referenceId: count.id,
      article,
      quantity: 2,
      at: NOW,
      reason: 'closing_adjustment',
      by: admin.id,
    });
  else state.shifts[0].closingReview = { status: 'pending' };
  const receive = cmd(
    'v4',
    {
      action: 'receive_before_closing',
      shiftId: ids.shift,
      shipmentId: state.shipments[0].id,
      article,
      undoAdjustment: true,
    },
    admin,
    { at: after },
  );
  state = applyCommand(state, receive, admin, after).state;
  expect(state.receipts[0].at).toBe(purchaseAt);
  expect(stockBalances(state)[article]).toBe(6);
  expect(purchaseAdjustedCount(state, count).differences?.[article]).toBe(0);
  expect(state.stock.filter((row) => row.adjustmentId)).toHaveLength(adjusted ? 1 : 0);
  if (!adjusted) {
    state.settings[0].v5 = { ...state.settings[0].v5, activatedAt: purchaseAt };
    const confirm = cmd(
      'v4',
      {
        action: 'closing_proposal',
        shiftId: ids.shift,
        notes: 'Recepción verificada',
      },
      other,
      { at: after },
    );
    state = applyCommand(state, confirm, other, after).state;
    expect(state.shifts[0].closingReview?.status).toBe('approved');
    expect(stockBalances(state)[article]).toBe(6);
  }
});

test('A-18 reparte pesos indivisibles con una línea fijada y desempata por orden original', () => {
  const lines = ['a', 'b', 'c'].map((article) => ({ article, quantity: 3, unitCost: 1000 }));
  const fixed = [{ ...lines[0], fixedAmount: 3001 }, ...lines.slice(1)];
  expect(distributePurchaseAmount(fixed, 9004, lines).map(purchaseLineAmount)).toEqual([3001, 3002, 3001]);
});

test('A-20 y sección 6.2 conservan fechas de las recepciones y asignan el resto a la más reciente', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const old = 'package:' + state.sizes[0].id;
  const replacement = 'package:' + state.sizes[1].id;
  const purchaseAt = '2026-11-30T17:00:00.000Z';
  const firstAt = '2026-12-01T17:00:00.000Z';
  const secondAt = '2026-12-03T17:00:00.000Z';
  const now = '2026-12-09T17:00:00.000Z';
  const save = cmd(
    'create_shipment',
    {
      from: 'Medellín',
      paidWith: 'treasury',
      locationId: ids.location,
      supplier: 'Compra ficticia',
      items: [{ article: old, quantity: 10, unitCost: 1000 }],
    },
    admin,
    { at: purchaseAt },
  );
  const shipment = applyCommand(state, save, admin, purchaseAt);
  state = shipment.state;
  for (const at of [firstAt, secondAt]) {
    const receive = cmd(
      'v4',
      {
        action: 'receive',
        shipmentId: shipment.result.referenceId,
        lines: { [old]: { good: 5, missing: 'later' } },
      },
      admin,
      { at },
    );
    state = applyCommand(state, receive, admin, at).state;
  }
  const plan = planExpenseCorrection(
    state,
    {
      expenseId: state.expenses[0].id,
      operation: 'edit',
      version: 0,
      reason: 'Se digitó mal la fecha y el tipo',
      at: '2026-12-01T16:00:00.000Z',
      items: [{ article: replacement, quantity: 9, unitCost: 1000 }],
    },
    now,
  );
  expect(plan.nextExpense?.businessDate).toBe('2026-12-01');
  expect(expenseStockChanges(plan, 'original').filter((row) => row.article === replacement)).toMatchObject([
    { at: firstAt, quantity: 4 },
    { at: secondAt, quantity: 5 },
  ]);
});

test('A-03 y A-04 resuelven primero la apertura y conservan 21 paquetes y 17 vasos', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const size = state.sizes[0].id;
  const pack = 'package:' + size;
  const cup = 'cup:' + size;
  for (const [article, quantity] of [
    [pack, 22],
    [cup, -2],
  ] as const)
    state.stock.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      referenceId: ids.shift,
      article,
      quantity,
      at: '2026-10-23T15:00:00.000Z',
      reason: 'fixture',
      by: admin.id,
    });
  const count = closed(state, {
    items: { [pack]: 21, [cup]: 17 },
    expectedItems: { [pack]: 22, [cup]: -2 },
    differences: { [pack]: -1, [cup]: 19 },
  });
  const next = {
    ...state.shifts[0],
    id: crypto.randomUUID(),
    requestedAt: after,
    openedAt: after,
    closedAt: undefined,
    closingCountId: undefined,
    closingReview: undefined,
    status: 'open' as const,
    blindOpening: { status: 'authorized' as const },
  };
  const opening = {
    ...count,
    id: crypto.randomUUID(),
    kind: 'opening' as const,
    shiftId: next.id,
    at: after,
  };
  state.shifts.push({ ...next, openingCountId: opening.id });
  state.counts.push(opening);
  expect(closingCupPackageHints(state, state.shifts[0], count)[0]?.packages).toBe(1);
  expect(openingCupPackageHints(state, state.shifts[1])[0]?.packages).toBe(1);
  const proposed = {
    action: 'closing_postreview',
    turnCorrection: true,
    shiftId: ids.shift,
    notes: 'Revisión ficticia',
    entries: [{ kind: 'opening_add', article: pack, quantity: 1, at: NOW }],
  };
  expect(() => run(state, 'v4', proposed, admin)).toThrow(/Primero resuelve el conteo de apertura/);
  const approve = cmd(
    'review_blind_opening',
    {
      action: 'approve_count',
      shiftId: next.id,
      resolution: 'count_error',
      notes: 'Paquete abierto',
      openPackageHints: [size],
    },
    admin,
    { at: after },
  );
  const reviewed = applyCommand(state, approve, admin, after);
  const vote = cmd('resolve_change', { requestId: reviewed.result.referenceId, approve: true }, other, {
    at: after,
  });
  state = applyCommand(reviewed.state, vote, other, after).state;
  expect(closingCupPackageHints(state, state.shifts[0], count)).toEqual([]);
  expect(state.packages.filter((row) => row.shiftId === ids.shift)).toHaveLength(1);
  expect(stockBalances(state)).toMatchObject({ [pack]: 21, [cup]: 17 });
});

test('A-39 captura un tanque personalizado, ajusta solo su sabor y cuenta como medición posterior', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const liquid = 'liquid:' + ids.flavor;
  state.flavors[0].name = 'Mango Biche';
  state = run(
    state,
    'start_audit',
    {
      when: 'in_shift',
      scope: 'custom',
      shiftId: ids.shift,
      cash: false,
      items: ['tank:' + ids.flavor],
    },
    admin,
  ).state;
  const audit = state.settings[0].auditRequest!;
  expect(audit.countFields).toEqual([]);
  expect(audit.tanks?.map((row) => row.flavorId)).toEqual([ids.flavor]);
  state = run(
    state,
    'v4',
    {
      action: 'submit_audit',
      auditId: audit.id,
      shiftId: ids.shift,
      attempt: 1,
      machineLevels: { [ids.flavor]: 0.5 },
      openBagLevels: { [ids.flavor]: 0 },
    },
    cashier,
  ).state;
  const measured = state.counts.at(-1)!;
  const request = state.requests.find((row) => row.referenceId === measured.id)!;
  state = run(
    state,
    'resolve_request',
    { requestId: request.id, approve: true, notes: 'Mango verificado' },
    other,
  ).state;
  expect(Object.keys(measured.items)).toEqual([liquid]);
  expect(stockBalances(state)[liquid]).toBe(measured.items[liquid]);
  expect(inventoryCountedAfter(state, liquid, '2026-10-23T15:00:00.000Z')).toBe(true);
});

test('A-25 reclasifica la pérdida ficticia del 4 de diciembre sin repetir el líquido medido', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const size = state.sizes[0];
  const cup = 'cup:' + size.id;
  const liquid = 'liquid:' + ids.flavor;
  const closingAt = '2026-12-05T00:30:00.000Z';
  const count = closed(state, { at: closingAt });
  const auditedAt = '2026-12-05T16:00:00.000Z';
  const global = {
    ...count,
    id: crypto.randomUUID(),
    kind: 'audit' as const,
    global: true,
    at: auditedAt,
    items: { [liquid]: 10 },
  };
  state.counts.push(global);
  state.requests.push({
    id: crypto.randomUUID(),
    by: admin.id,
    type: 'difference',
    referenceId: global.id,
    status: 'approved',
    at: auditedAt,
    notes: 'Arqueo ficticio',
  });
  const loss = crypto.randomUUID();
  state.requests.push({
    id: loss,
    by: admin.id,
    type: 'difference',
    status: 'approved',
    at: closingAt,
    notes: 'Vaso faltante',
    merma: {
      type: 'Cierre',
      article: cup,
      quantity: 1,
      shiftId: ids.shift,
      sourceId: count.id,
      state: 'open',
      saleValue: 0,
      unitCost: 250,
      components: {},
      history: [],
      recoveries: [],
    },
  });
  const recategorize = cmd(
    'v4',
    {
      action: 'reconcile',
      kind: 'served',
      mermaId: loss,
      notes: 'El vaso llevaba licor',
    },
    admin,
    { at: auditedAt },
  );
  state = applyCommand(state, recategorize, admin, auditedAt).state;
  const losses = state.requests.filter((row) => row.merma);
  expect(losses).toHaveLength(1);
  expect(losses[0]).toMatchObject({ id: loss, merma: { saleValue: size.alcoholPrice } });
  expect(losses[0].merma?.history.at(-1)?.notes).toContain('Pérdida corregida a vaso servido');
  expect(state.stock.some((row) => row.article === liquid && row.reason === 'merma_served')).toBe(false);
});

test('A-06 y A-11 conservan la diferencia del paquete tras un arqueo solo de efectivo', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const shift = state.shifts[0];
  const pack = 'package:' + state.sizes[0].id;
  const original: Count = {
    id: crypto.randomUUID(),
    shiftId: shift.id,
    kind: 'opening',
    by: cashier.id,
    at: NOW,
    items: { [pack]: 21 },
    expectedItems: { [pack]: 22 },
    differences: { [pack]: -1 },
    cash: 10000,
    expectedCash: 20000,
    difference: -10000,
    notes: '',
  };
  const cashOnly: Count = {
    ...original,
    id: crypto.randomUUID(),
    kind: 'audit',
    at: after,
    cash: 20000,
    difference: 0,
    items: {},
    differences: {},
    expectedItems: {},
  };
  state.counts.push(original, cashOnly);
  shift.openingCountId = original.id;
  shift.blindOpening = { status: 'review', auditCountIds: [cashOnly.id] };
  expect(() => run(state, 'v4', { action: 'start_closing', shiftId: shift.id }, cashier)).toThrow(/apertura/);
  expect(() => run(state, 'submit_blind_count', { kind: 'closing', shiftId: shift.id }, cashier)).toThrow(
    /apertura/,
  );
  expect(() => run(state, 'submit_closing', { shiftId: shift.id }, cashier)).toThrow(/apertura/);
  state = run(
    state,
    'review_blind_opening',
    {
      action: 'authorize',
      shiftId: shift.id,
      notes: 'Efectivo confirmado; revisar el paquete',
    },
    admin,
  ).state;
  expect(state.shifts[0].blindOpening?.status).toBe('authorized');
  expect(state.shifts[0].openingAuthorization?.by).toBe(admin.id);
  expect(state.counts).toEqual([original, cashOnly]);
});
