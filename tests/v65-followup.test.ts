import { expect, test } from 'vitest';
import {
  applyCommand,
  cashExpected,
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
import { shiftBlocksSales } from '../src/domain/access.ts';
import { globalArticles, machines } from '../src/domain/v5-inventory.ts';
import { approvedSupplyCounts, supplyCoverage } from '../src/domain/supply-consumption.ts';
import { logistics } from '../src/domain/logistics-report.ts';
import type { Count, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, NOW, order, other, run } from './support/fixture.ts';

const after = '2026-10-23T17:00:00.000Z';
const later = '2026-10-23T18:00:00.000Z';

function addStock(state: State, article: string, quantity: number, at: string, countId?: string) {
  const id = crypto.randomUUID();
  state.stock.push({
    id,
    eventId: id,
    article,
    quantity,
    at,
    by: admin.id,
    reason: countId ? 'audit_adjustment' : 'fixture',
    referenceId: countId ?? ids.shift,
  });
  return id;
}

function atCommand(
  state: State,
  type: Parameters<typeof cmd>[0],
  payload: Record<string, unknown>,
  actor: typeof admin,
  at: string,
) {
  return applyCommand(
    state,
    cmd(type, payload, actor, { at, configVersion: state.settings[0].version }),
    actor,
    at,
  );
}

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

test.each([false, true])(
  'A-02 bloquea un gasto posterior a la propuesta del asistente, corrección=%s',
  (turnCorrection) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const cup = 'cup:' + state.sizes[0].id;
    closed(state, { items: { [cup]: 5 }, expectedItems: { [cup]: 5 } });
    state.shifts[0].closingReview = { status: 'pending' };
    state = run(
      state,
      'v4',
      turnCorrection
        ? {
            action: 'closing_proposal',
            turnCorrection,
            shiftId: ids.shift,
            notes: 'Conteo de prueba',
            entries: [{ kind: 'shortage', article: cup, quantity: 1 }],
          }
        : { action: 'closing_proposal', shiftId: ids.shift, cash: 19999, notes: 'Conteo de prueba' },
      admin,
    ).state;
    const proposalId = state.shifts[0].v4Reviews!.at(-1)!.id;
    const expense = atCommand(
      state,
      'expense',
      {
        source: 'cash',
        shiftId: ids.shift,
        amount: 2000,
        category: 'Aseo',
        supplier: 'Tienda ficticia',
        notes: 'Gasto pendiente de prueba',
      },
      admin,
      after,
    );
    state = expense.state;
    const vote = {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId,
      approve: true,
      notes: 'De acuerdo',
    };
    expect(() => atCommand(state, 'v4', vote, other, later)).toThrow(/gastos en efectivo pendientes/);
    expect(state.shifts[0].v4Reviews!.at(-1)).toMatchObject({ id: proposalId, status: 'pending' });
    expect(state.expenses.at(-1)?.status).toBe('pending');
  },
);

test('A-03 y A-32 un voto anterior no aprueba ni rechaza la propuesta que lo reemplazó', () => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const pack = 'package:' + state.sizes[0].id;
  closed(state, { items: { [pack]: 10 }, expectedItems: { [pack]: 10 } });
  state.shifts[0].closingReview = { status: 'pending' };
  const propose = { action: 'closing_proposal', shiftId: ids.shift, notes: 'Paquetes contados' };
  state = run(state, 'v4', { ...propose, items: { [pack]: 9 } }, admin).state;
  const stale = state.shifts[0].v4Reviews!.at(-1)!.id;
  const vote = { action: 'closing_resolve', shiftId: ids.shift, notes: 'Revisado', proposalId: stale };
  state = run(state, 'v4', { ...vote, approve: false }, other).state;
  state = run(state, 'v4', { ...propose, items: { [pack]: 1 } }, admin).state;
  const latest = state.shifts[0].v4Reviews!.at(-1)!;
  expect(latest.count.items[pack]).toBe(1);
  for (const approve of [true, false]) {
    expect(() => run(state, 'v4', { ...vote, approve }, other)).toThrow(/propuesta de cierre cambió/);
  }
  expect(() => run(state, 'v4', { ...vote, proposalId: undefined, approve: true }, other)).toThrow(/cambió/);
  state = run(state, 'v4', { ...vote, proposalId: latest.id, approve: true }, other).state;
  expect(state.shifts[0].v4Reviews!.at(-1)?.status).toBe('approved');
});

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
  expect(state.receipts[0].at).toBe('2026-10-23T15:59:59.999Z');
  expect(stockBalances(state, purchaseAt)[article]).toBe(4);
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
  expect(distributePurchaseAmount(fixed, 9004).map(purchaseLineAmount)).toEqual([3001, 3002, 3001]);
});

test.each([false, true])(
  'A-05 conserva el corte que absorbió la recepción con referencia=%s',
  (reference) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const article = 'package:' + state.sizes[0].id;
    const buyAt = '2026-10-23T15:30:00.000Z';
    const initial = addStock(state, article, 4, '2026-10-23T15:00:00.000Z');
    state = atCommand(
      state,
      'create_shipment',
      {
        from: 'Tarazá',
        supplier: 'Tienda ficticia',
        items: [{ article, quantity: 2, unitCost: 1000 }],
      },
      admin,
      buyAt,
    ).state;
    const count = closed(state, {
      items: { [article]: 6 },
      expectedItems: { [article]: 4 },
      differences: { [article]: 2 },
      stockEventIds: [initial],
    });
    const adjustment = addStock(state, article, 2, '2026-10-23T16:30:00.000Z', count.id);
    const beforeApproval: Count = {
      ...count,
      id: crypto.randomUUID(),
      kind: 'audit',
      at: '2026-10-23T16:15:00.000Z',
    };
    const following: Count = {
      ...count,
      id: crypto.randomUUID(),
      kind: 'audit',
      global: true,
      at: after,
      expectedItems: { [article]: 6 },
      differences: { [article]: 0 },
      stockEventIds: [initial, adjustment],
    };
    state.counts.push(beforeApproval, following);
    if (reference) state.settings[0].rehearsalBaseline = { at: after, countId: following.id, by: admin.id };
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive_before_closing',
        shiftId: ids.shift,
        shipmentId: state.shipments[0].id,
        article,
        undoAdjustment: true,
        effectiveAt: buyAt,
      },
      admin,
      later,
    ).state;
    expect(stockBalances(state, buyAt)[article]).toBe(6);
    expect(stockBalances(state, NOW)[article]).toBe(6);
    expect(stockBalances(state, after)[article]).toBe(6);
    expect(stockBalances(state)[article]).toBe(6);
    expect(purchaseAdjustedCount(state, count).differences?.[article]).toBe(0);
    expect(purchaseAdjustedCount(state, beforeApproval).differences?.[article]).toBe(0);
    expect(purchaseAdjustedCount(state, following).differences?.[article]).toBe(0);
    expect(state.counts.find((row) => row.id === count.id)).toEqual(count);
    expect(state.stock.find((row) => row.adjustmentId === adjustment)).toMatchObject({
      article,
      quantity: -2,
      referenceId: state.receipts[0].id,
      at: NOW,
      recordedAt: later,
    });
  },
);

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

test.each([3, 10])(
  'A-18 y A-20 preservan las tandas recibidas al corregir un envío de diez a %s',
  (firstQuantity) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    state.attachments[0].status = 'uploaded';
    const old = 'package:' + state.sizes[0].id;
    const replacement = 'package:' + state.sizes[1].id;
    state = run(
      state,
      'create_shipment',
      {
        from: 'Medellín',
        paidWith: 'treasury',
        locationId: ids.location,
        supplier: 'Tienda ficticia',
        items: [{ article: old, quantity: 10, unitCost: 1000 }],
      },
      admin,
    ).state;
    const shipmentId = state.shipments[0].id;
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive',
        shipmentId,
        lines: { [old]: { good: 2, missing: 'later' } },
      },
      admin,
      after,
    ).state;
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive',
        shipmentId,
        notes: 'Se extravió parte del envío',
        lines: { [old]: { good: 3, damaged: 1, missing: 'lost', photos: [ids.photo] } },
      },
      admin,
      later,
    ).state;
    const receipt = state.receipts.at(-1)!;
    state = atCommand(
      state,
      'v4',
      {
        action: 'review_receipt',
        receiptId: receipt.id,
        article: old,
        good: 0,
        notes: 'Daño y faltante verificados',
      },
      other,
      later,
    ).state;
    const history = structuredClone(state.receipts);
    const payload = {
      action: 'correct_expense',
      expenseId: state.expenses[0].id,
      operation: 'edit',
      version: 0,
      reason: 'Se digitó mal el tipo de paquete',
      items: [{ article: replacement, quantity: firstQuantity, unitCost: 1000 }],
    };
    const plan = planExpenseCorrection(state, payload, later);
    const original = expenseStockChanges(plan, 'original', later);
    expect(expenseStockChanges(plan, 'approval', later)).toEqual(original);
    expect(original.filter((row) => row.article === replacement)).toMatchObject([
      { at: after, quantity: firstQuantity === 3 ? 1 : 2 },
      { at: later, quantity: firstQuantity === 3 ? 2 : 3 },
    ]);
    const change = atCommand(state, 'v4', payload, admin, later);
    state = atCommand(
      change.state,
      'resolve_change',
      {
        requestId: change.result.referenceId,
        approve: true,
        inventoryTiming: 'approval',
        expenseCountEffects: [],
      },
      other,
      later,
    ).state;
    expect(stockBalances(state)).toMatchObject({ [old]: 0, [replacement]: Math.min(firstQuantity, 5) });
    const losses = structuredClone(state.requests.filter((row) => row.merma?.receiptId === receipt.id));
    if (firstQuantity === 3) {
      const revised = {
        ...payload,
        version: 1,
        items: [{ article: replacement, quantity: 10, unitCost: 1000 }],
      };
      const restore = planExpenseCorrection(state, revised, later);
      expect(expenseStockChanges(restore, 'original', later)).toEqual([
        { article: replacement, at: after, quantity: 1, reason: 'expense_purchase' },
        { article: replacement, at: later, quantity: 1, reason: 'expense_purchase' },
      ]);
      const proposal = atCommand(state, 'v4', revised, admin, later);
      const approval = cmd(
        'resolve_change',
        {
          requestId: proposal.result.referenceId,
          approve: true,
          inventoryTiming: 'original',
          expenseCountEffects: [],
        },
        other,
        { at: later },
      );
      state = applyCommand(proposal.state, approval, other, later).state;
      expect(applyCommand(state, approval, other, later).state).toEqual(state);
    }
    expect(stockBalances(state)).toMatchObject({ [old]: 0, [replacement]: 5 });
    expect(state.receipts).toEqual(history);
    expect(state.requests.filter((row) => row.merma?.receiptId === receipt.id)).toEqual(losses);
    expect(logistics(state).shipments[0]).toMatchObject({ sent: 10000, received: 5000, losses: 5000 });
  },
);

test.each([
  { batches: [3, 7], kept: [2, 4] },
  { batches: [2, 3, 5], kept: [2, 2, 2] },
])(
  'A-18 y A-20 reclasifican cuatro paquetes de las tandas $batches y conservan seis',
  ({ batches, kept }) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const original = 'package:' + state.sizes[0].id;
    const replacement = 'package:' + state.sizes[1].id;
    state = run(
      state,
      'create_shipment',
      {
        from: 'Medellín',
        supplier: 'Tienda ficticia',
        paidWith: 'treasury',
        locationId: ids.location,
        items: [{ article: original, quantity: 10, unitCost: 1000 }],
      },
      admin,
    ).state;
    const shipmentId = state.shipments[0].id;
    const dates = batches.map((_, index) => `2026-10-23T${17 + index}:00:00.000Z`);
    for (const [index, good] of batches.entries())
      state = atCommand(
        state,
        'v4',
        {
          action: 'receive',
          shipmentId,
          lines: { [original]: { good, missing: 'later' } },
        },
        admin,
        dates[index],
      ).state;
    const receipts = structuredClone(state.receipts);
    const losses = structuredClone(state.requests.filter((row) => row.merma));
    const now = '2026-10-23T21:00:00.000Z';
    const change = atCommand(
      state,
      'v4',
      {
        action: 'correct_expense',
        operation: 'edit',
        version: 0,
        expenseId: state.expenses[0].id,
        reason: 'Seis paquetes eran del tamaño original y cuatro de otro',
        items: [
          { article: original, quantity: 6, unitCost: 1000 },
          { article: replacement, quantity: 4, unitCost: 1000 },
        ],
      },
      admin,
      now,
    );
    const approval = cmd(
      'resolve_change',
      {
        requestId: change.result.referenceId,
        approve: true,
        inventoryTiming: 'original',
        expenseCountEffects: [],
      },
      other,
      { at: now },
    );
    state = applyCommand(change.state, approval, other, now).state;
    expect(stockBalances(state)).toMatchObject({ [original]: 6, [replacement]: 4 });
    const after = (article: string, at: string) =>
      state.stock
        .filter((row) => row.article === article && row.at === at)
        .reduce((total, row) => total + row.quantity, 0);
    expect(dates.map((at) => after(original, at))).toEqual(kept);
    expect(dates.map((at, index) => after(replacement, at))).toEqual(
      batches.map((quantity, index) => quantity - kept[index]),
    );
    expect(state.receipts).toEqual(receipts);
    expect(state.requests.filter((row) => row.merma)).toEqual(losses);
    expect(applyCommand(state, approval, other, now).state.stock).toEqual(state.stock);
  },
);

test.each([false, true])('A-18 reclasifica hacia un tamaño ya recibido, orden inverso=%s', (reverse) => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const original = 'package:' + state.sizes[0].id;
  const replacement = 'package:' + state.sizes[1].id;
  state = run(
    state,
    'create_shipment',
    {
      from: 'Medellín',
      supplier: 'Tienda ficticia',
      paidWith: 'treasury',
      locationId: ids.location,
      items: [
        { article: original, quantity: 10, unitCost: 1000 },
        { article: replacement, quantity: 2, unitCost: 1000 },
      ],
    },
    admin,
  ).state;
  const shipmentId = state.shipments[0].id;
  for (const [at, good] of [
    [after, 3],
    [later, 7],
  ] as const)
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive',
        shipmentId,
        lines: {
          [original]: { good, missing: 'later' },
          [replacement]: { good: at === after ? 2 : 0, missing: 'later' },
        },
      },
      admin,
      at,
    ).state;
  const receipts = structuredClone(state.receipts);
  const items = [
    { article: original, quantity: 6, unitCost: 1000 },
    { article: replacement, quantity: 6, unitCost: 1000 },
  ];
  const change = atCommand(
    state,
    'v4',
    {
      action: 'correct_expense',
      operation: 'edit',
      version: 0,
      expenseId: state.expenses[0].id,
      reason: 'Seis paquetes de cada tamaño',
      items: reverse ? items.toReversed() : items,
    },
    admin,
    later,
  );
  const approval = cmd(
    'resolve_change',
    {
      requestId: change.result.referenceId,
      approve: true,
      inventoryTiming: 'original',
      expenseCountEffects: [],
    },
    other,
    { at: later },
  );
  state = applyCommand(change.state, approval, other, later).state;
  expect(stockBalances(state)).toMatchObject({ [original]: 6, [replacement]: 6 });
  expect(state.receipts).toEqual(receipts);
  const byDate = (article: string, at: string) =>
    state.stock
      .filter((row) => row.article === article && row.at === at)
      .reduce((sum, row) => sum + row.quantity, 0);
  expect([byDate(original, after), byDate(original, later)]).toEqual([2, 4]);
  expect([byDate(replacement, after), byDate(replacement, later)]).toEqual([3, 3]);
  expect(applyCommand(state, approval, other, later).state).toEqual(state);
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

function contingencyOpening() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.shifts[0].status = 'requested';
  const offlineCashier = { ...cashier, online: false, offlineAdminId: admin.id };
  return run(state, 'authorize_shift', { shiftId: ids.shift, base: 20000 }, offlineCashier).state;
}

test.each([true, false])(
  'A-08 y A-09 un global posterior conserva la apertura de contingencia, aprueba=%s',
  (approve) => {
    let state = contingencyOpening();
    state.shifts[0].blindOpening!.depth = 'deep';
    const authorized = state.shifts[0].openingAuthorization;
    const payload = {
      action: 'global_count',
      shiftId: ids.shift,
      cash: 27000,
      items: Object.fromEntries(
        globalArticles(state)
          .filter((a) => !a.id.startsWith('liquid:'))
          .map((a) => [a.id, 0]),
      ),
      machineLevels: Object.fromEntries(machines(state).map((m) => [m.id, 0])),
    };
    state = atCommand(state, 'v4', payload, cashier, after).state;
    state = atCommand(state, 'v4', payload, cashier, after).state;
    state = atCommand(
      state,
      'v4',
      {
        action: 'global_review',
        requestId: state.shifts[0].v5GlobalRequestId,
        approve,
        notes: 'Arqueo posterior',
      },
      other,
      later,
    ).state;
    expect(state.counts.at(-1)?.kind).toBe('audit');
    expect(state.shifts[0]).toMatchObject({
      base: 20000,
      openingAuthorization: authorized,
      blindOpening: { status: 'authorized' },
    });
    expect(shiftBlocksSales(state.shifts[0])).toBe(false);
    expect(order(state).order).toBeTruthy();
  },
);

test('A-08 aprobar el arqueo solicitado resuelve la solicitud original de contingencia', () => {
  let state = contingencyOpening();
  const requestId = state.requests.find(
    (row) => row.referenceId === ids.shift && row.status === 'pending',
  )!.id;
  const payload = { action: 'request_audit', shiftId: ids.shift, cash: true };
  expect(() => atCommand(state, 'review_blind_opening', payload, admin, after)).toThrow(/Otro administrador/);
  state = atCommand(state, 'review_blind_opening', payload, other, after).state;
  expect(shiftBlocksSales(state.shifts[0])).toBe(false);
  const auditId = state.shifts[0].blindOpening!.audit!.id;
  state = atCommand(
    state,
    'submit_blind_opening_audit',
    { shiftId: ids.shift, auditId, cash: 20000 },
    cashier,
    later,
  ).state;
  expect(state.counts.at(-1)).toMatchObject({ cutoffAt: later, expectedCash: 20000 });
  const proposal = atCommand(
    state,
    'review_blind_opening',
    {
      action: 'approve_count',
      shiftId: ids.shift,
      notes: 'Base verificada',
    },
    other,
    later,
  );
  const third = { ...other, id: ids.third };
  expect(() =>
    atCommand(
      proposal.state,
      'resolve_change',
      { requestId: proposal.result.referenceId, approve: true },
      admin,
      later,
    ),
  ).toThrow(/Otro administrador/);
  state = atCommand(
    proposal.state,
    'resolve_change',
    { requestId: proposal.result.referenceId, approve: true },
    third,
    later,
  ).state;
  expect(state.requests.find((row) => row.id === requestId)).toMatchObject({
    status: 'approved',
    reviewedBy: third.id,
  });
  expect(state.shifts[0].blindOpening?.status).toBe('reviewed');
  expect(cashExpected(state, ids.shift)).toBe(20000);
});

test('E-05 y E-06 el conteo de contingencia incluye las ventas y habilita el cierre', () => {
  let state = contingencyOpening();
  state.shifts[0].base = 100000;
  const cup = 'cup:' + state.sizes[0].id;
  addStock(state, cup, 50, NOW);
  const request = { action: 'request_audit', shiftId: ids.shift, cash: true, items: [cup] };
  state = atCommand(state, 'review_blind_opening', request, other, after).state;
  expect(() => atCommand(state, 'review_blind_opening', request, other, after)).toThrow(/arqueo pendiente/);
  expect(() => run(state, 'v4', { action: 'start_closing', shiftId: ids.shift }, cashier)).toThrow(/arqueo/);
  expect(() => run(state, 'submit_blind_count', { shiftId: ids.shift, kind: 'closing' }, cashier)).toThrow(
    /arqueo/,
  );
  expect(() => run(state, 'submit_closing', { shiftId: ids.shift }, cashier)).toThrow(/arqueo/);
  const saleAt = '2026-10-23T17:10:00.000Z';
  const sale = atCommand(
    state,
    'create_order',
    {
      lines: [{ flavorId: ids.plain, sizeId: state.sizes[0].id, quantity: 3 }],
    },
    cashier,
    saleAt,
  );
  state = atCommand(
    sale.state,
    'pay',
    {
      orderId: sale.result.referenceId,
      method: 'cash',
      deliver: true,
    },
    cashier,
    saleAt,
  ).state;
  const auditId = state.shifts[0].blindOpening!.audit!.id;
  state = atCommand(
    state,
    'submit_blind_opening_audit',
    {
      shiftId: ids.shift,
      auditId,
      cash: 130000,
      items: { [cup]: 47 },
    },
    cashier,
    later,
  ).state;
  expect(state.counts.at(-1)).toMatchObject({
    requestedAt: after,
    cutoffAt: later,
    difference: 0,
    expectedCash: 130000,
    expectedItems: { [cup]: 47 },
    differences: { [cup]: 0 },
  });
  expect(
    atCommand(state, 'v4', { action: 'start_closing', shiftId: ids.shift }, cashier, later).state.shifts[0]
      .v4ClosingStarted,
  ).toBe(true);
  const before = state.stock;
  const approval = atCommand(
    state,
    'review_blind_opening',
    {
      action: 'approve_count',
      shiftId: ids.shift,
      notes: 'Conteo verificado',
    },
    other,
    later,
  );
  const third = { ...other, id: ids.third };
  state = atCommand(
    approval.state,
    'resolve_change',
    {
      requestId: approval.result.referenceId,
      approve: true,
    },
    third,
    later,
  ).state;
  expect(state.stock).toEqual(before);
  expect(stockBalances(state)[cup]).toBe(47);
  expect(cashExpected(state, ids.shift)).toBe(130000);
});

test('E-06 un turno histórico usa su cierre para resolver el arqueo pendiente de contingencia', () => {
  let state = contingencyOpening();
  state = atCommand(
    state,
    'review_blind_opening',
    {
      action: 'request_audit',
      shiftId: ids.shift,
      cash: true,
    },
    other,
    after,
  ).state;
  const closing = closed(state);
  const pending = state.requests.find((row) => row.referenceId === ids.shift && row.status === 'pending')!;
  const before = structuredClone({ stock: state.stock, payments: state.payments });
  const result = atCommand(
    state,
    'review_blind_opening',
    {
      action: 'review_contingency',
      shiftId: ids.shift,
      notes: 'Verificado con el efectivo del cierre',
    },
    other,
    later,
  );
  expect(result.state.requests.find((row) => row.id === pending.id)?.status).toBe('approved');
  expect(result.state.shifts[0].blindOpening).toMatchObject({
    status: 'reviewed',
    review: { countId: closing.id },
  });
  expect(result.state.shifts[0].blindOpening?.audit).toBeUndefined();
  expect(result.state.stock).toEqual(before.stock);
  expect(result.state.payments).toEqual(before.payments);
});

test('A-08 permite pedir arqueo a una apertura con diferencia ya autorizada', () => {
  const state = fixture();
  state.shifts[0].blindOpening = { status: 'authorized', reviewReason: 'differences' };
  state.shifts[0].openingAuthorization = { mode: 'admin', at: NOW, reason: 'differences', by: admin.id };
  const payload = { action: 'request_audit', shiftId: ids.shift, cash: true };
  const started = atCommand(state, 'review_blind_opening', payload, other, after).state;
  expect(shiftBlocksSales(started.shifts[0])).toBe(false);
  expect(started.shifts[0].blindOpening?.audit).toMatchObject({ cash: true });
  expect(() => atCommand(started, 'review_blind_opening', payload, other, later)).toThrow(/arqueo pendiente/);
});

test.each([false, true])(
  'A-14 aceptar el excedente antiguo respeta el conteo posterior, con referencia=%s',
  (reference) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const item = 'supply:bolsa-t25';
    addStock(state, item, 4, '2026-10-23T15:00:00.000Z');
    function countAt(actual: number, at: string, reference = false) {
      state = atCommand(
        state,
        'start_audit',
        {
          when: 'in_shift',
          scope: reference ? 'global' : 'custom',
          shiftId: ids.shift,
          cash: false,
          items: [item],
        },
        admin,
        at,
      ).state;
      const audit = state.settings[0].auditRequest!;
      state = atCommand(
        state,
        'v4',
        {
          action: 'submit_audit',
          auditId: audit.id,
          shiftId: ids.shift,
          attempt: 1,
          cash: 20000,
          items: {
            ...Object.fromEntries((audit.countFields ?? []).map((row) => [row.id, 0])),
            [item]: actual,
          },
          machineLevels: Object.fromEntries((audit.tanks ?? []).map((row) => [row.id, 0])),
          openBagLevels: Object.fromEntries((audit.openBags ?? []).map((row) => [row.id, 0])),
        },
        cashier,
        at,
      ).state;
      const count = state.counts.at(-1)!;
      const request = state.requests.find((row) => row.referenceId === count.id)!;
      state = atCommand(
        state,
        'resolve_request',
        { requestId: request.id, approve: true, notes: 'Conteo verificado' },
        other,
        at,
      ).state;
      if (reference) {
        // PR #49: la referencia se propone en Configuración y la aprueba otro admin.
        const proposal = atCommand(
          state,
          'v4',
          { action: 'inventory_reference', countId: count.id },
          admin,
          at,
        );
        state = atCommand(
          proposal.state,
          'resolve_change',
          { requestId: proposal.result.referenceId, approve: true },
          other,
          at,
        ).state;
        expect(state.settings[0].v5?.referenceCountId).toBe(count.id);
      }
      return count;
    }
    state.settings[0].supplies = { [item]: { initialized: true, unit: 'paquete' } };
    const old = countAt(40, NOW);
    const newCount = countAt(4, after, reference);
    expect(stockBalances(state)[item]).toBe(4);
    const pending = state.requests.find((row) => row.referenceId === old.id && row.supplySurplus)!;
    state = atCommand(
      state,
      'v4',
      { action: 'resolve_supply_surplus', requestId: pending.id, decision: 'accept' },
      admin,
      later,
    ).state;
    expect(stockBalances(state, NOW)[item]).toBe(40);
    expect(stockBalances(state, after)[item]).toBe(4);
    expect(stockBalances(state)[item]).toBe(4);
    expect(supplyCoverage(state, approvedSupplyCounts(state), item)).toMatchObject({
      quantity: 4,
      at: newCount.at,
      weekly: 0,
    });
  },
);

test.each([0, 1])(
  'A-33 cruza el faltante de apertura con el cierre anterior, cobertura previa=%s',
  (covered) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const cup = 'cup:' + state.sizes[0].id;
    addStock(state, cup, 5, '2026-10-23T15:00:00.000Z');
    const prior = closed(state, {
      items: { [cup]: 5 },
      expectedItems: { [cup]: 5 },
      differences: { [cup]: 0 },
    });
    state.shifts[0].closingReview = { status: 'pending' };
    state = run(
      state,
      'v4',
      { action: 'closing_proposal', shiftId: ids.shift, notes: 'Verificar en apertura', adjust: false },
      admin,
    ).state;
    if (covered) {
      const id = crypto.randomUUID();
      state.requests.push({
        id,
        type: 'difference',
        by: admin.id,
        at: NOW,
        status: 'approved',
        notes: 'Pérdida previa',
        merma: {
          type: 'Cierre',
          article: cup,
          quantity: covered,
          shiftId: ids.shift,
          sourceId: prior.id,
          unitCost: 1,
          saleValue: 0,
          state: 'open',
          history: [],
          recoveries: [],
        },
      });
    }
    const next = { ...fixture().shifts[0], id: crypto.randomUUID(), openedAt: after, requestedAt: after };
    const opening = {
      ...prior,
      id: crypto.randomUUID(),
      kind: 'opening' as const,
      at: after,
      shiftId: next.id,
      items: { [cup]: 3 },
      expectedItems: { [cup]: 5 },
      differences: { [cup]: -2 },
    };
    state.counts.push(opening);
    state.shifts.push({
      ...next,
      openingCountId: opening.id,
      reconcileClosingId: ids.shift,
      blindOpening: { status: 'review' },
    });
    const proposal = atCommand(
      state,
      'review_blind_opening',
      {
        action: 'approve_count',
        shiftId: next.id,
        resolution: 'previous_shortage',
        notes: 'Faltó en el turno anterior',
      },
      admin,
      later,
    );
    state = atCommand(
      proposal.state,
      'resolve_change',
      { requestId: proposal.result.referenceId, approve: true },
      other,
      later,
    ).state;
    const losses = state.requests
      .filter((row) => row.merma?.article === cup)
      .map((row) => row.merma!.quantity);
    expect(losses).toEqual(covered ? [covered, 2 - covered] : [2]);
    expect(state.shifts[0].closingReview?.inventoryVerification?.status).toBe('verified');
  },
);

test.each([
  { quantities: [6, 4, 1], keptB: [1, 3], receivedC: [0, 0] },
  { quantities: [7, 4, 0], keptB: [1, 3], receivedC: [0, 0] },
  { quantities: [6, 3, 1], keptB: [1, 2], receivedC: [0, 1] },
])('A-18/A-20 conservan el reparto aprobado en una segunda edición: $quantities', (scenario) => {
  let state = fixture();
  state.settings[0].v4Enabled = true;
  const [a, b, c] = state.sizes.map((size) => 'package:' + size.id);
  const line = (article: string, quantity: number) => ({ article, quantity, unitCost: 1000 });
  state = run(
    state,
    'create_shipment',
    {
      from: 'Medellín',
      supplier: 'Tienda ficticia',
      paidWith: 'treasury',
      locationId: ids.location,
      items: [line(a, 10)],
    },
    admin,
  ).state;
  const shipmentId = state.shipments[0].id;
  for (const [at, good] of [
    [after, 3],
    [later, 7],
  ] as const)
    state = atCommand(
      state,
      'v4',
      { action: 'receive', shipmentId, lines: { [a]: { good, missing: 'later' } } },
      admin,
      at,
    ).state;
  const receipts = structuredClone(state.receipts);
  const approve = (items: ReturnType<typeof line>[], version: number, at: string) => {
    const request = atCommand(
      state,
      'v4',
      {
        action: 'correct_expense',
        expenseId: state.expenses[0].id,
        operation: 'edit',
        version,
        reason: 'Corrección de paquetes de prueba',
        items,
      },
      admin,
      at,
    );
    const approval = cmd(
      'resolve_change',
      {
        requestId: request.result.referenceId,
        approve: true,
        inventoryTiming: 'original',
        expenseCountEffects: [],
      },
      other,
      { at },
    );
    state = applyCommand(request.state, approval, other, at).state;
    expect(applyCommand(state, approval, other, at).state.stock).toEqual(state.stock);
  };
  const byDate = (article: string) =>
    [after, later].map((at) =>
      state.stock
        .filter((row) => row.article === article && row.at === at)
        .reduce((sum, row) => sum + row.quantity, 0),
    );
  approve([line(a, 6), line(b, 4)], 0, '2026-10-23T19:00:00.000Z');
  expect(byDate(a)).toEqual([2, 4]);
  expect(byDate(b)).toEqual([1, 3]);
  const articles = [a, b, c];
  approve(
    scenario.quantities.flatMap((quantity, index) => (quantity ? [line(articles[index], quantity)] : [])),
    1,
    '2026-10-23T20:00:00.000Z',
  );
  expect(byDate(a)).toEqual([2, 4]);
  expect(byDate(b)).toEqual(scenario.keptB);
  expect(byDate(c)).toEqual(scenario.receivedC);
  expect(state.receipts).toEqual(receipts);
});

test.each([false, true])(
  'conserva la fecha y el cupo de una recuperación histórica, sustituye B=%s',
  (replaceB) => {
    const receivedAt = '2026-10-23T17:00:00.000Z';
    const reviewedAt = '2026-10-24T18:00:00.000Z';
    const approvedAt = '2026-10-25T19:00:00.000Z';
    let state = fixture();
    state.settings[0].v4Enabled = true;
    state.attachments[0].status = 'uploaded';
    const [a, b, c] = state.sizes.map(({ id }) => 'package:' + id);
    const line = (article: string, quantity: number) => ({ article, quantity, unitCost: 1000 });
    state = run(
      state,
      'create_shipment',
      {
        from: 'Medellín',
        supplier: 'Compra ficticia',
        paidWith: 'treasury',
        locationId: ids.location,
        items: [line(a, 2), line(b, 1)],
      },
      admin,
    ).state;
    const shipmentId = state.shipments[0].id;
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive',
        shipmentId,
        lines: { [a]: { good: 1, damaged: 1, photos: [ids.photo] }, [b]: { good: 1 } },
      },
      admin,
      receivedAt,
    ).state;
    const receiptId = state.receipts[0].id;
    state = atCommand(
      state,
      'v4',
      {
        action: 'review_receipt',
        receiptId,
        article: a,
        good: 1,
        notes: 'Unidad recuperada',
      },
      other,
      reviewedAt,
    ).state;
    const recovered = state.stock.find(
      (row) => row.reason === 'receipt_correction' && row.referenceId === receiptId,
    )!;
    recovered.at = reviewedAt;
    delete recovered.recordedAt;
    const receipts = structuredClone(state.receipts);
    const stockLength = state.stock.length;
    const proposal = atCommand(
      state,
      'v4',
      {
        action: 'correct_expense',
        expenseId: state.expenses[0].id,
        operation: 'edit',
        version: 0,
        reason: 'Edición ficticia de otra línea',
        items: replaceB ? [line(a, 2), line(c, 1)] : [line(a, 2), line(b, 1), line(c, 1)],
      },
      admin,
      approvedAt,
    );
    const approval = cmd(
      'resolve_change',
      {
        requestId: proposal.result.referenceId,
        approve: true,
        inventoryTiming: 'original',
        expenseCountEffects: [],
      },
      other,
      { at: approvedAt },
    );
    state = applyCommand(proposal.state, approval, other, approvedAt).state;
    const byDate = (at: string) =>
      [a, b, c].map((article) =>
        state.stock
          .filter((row) => row.article === article && row.at === at)
          .reduce((sum, row) => sum + row.quantity, 0),
      );
    expect(byDate(receivedAt)).toEqual(replaceB ? [1, 0, 1] : [1, 1, 0]);
    expect(byDate(reviewedAt)).toEqual([1, 0, 0]);
    expect(
      state.stock
        .slice(stockLength)
        .map(({ article, quantity, at, referenceId }) => [article, quantity, at, referenceId]),
    ).toEqual(
      replaceB
        ? [
            [b, -1, receivedAt, shipmentId],
            [c, 1, receivedAt, shipmentId],
          ]
        : [],
    );
    expect(state.receipts).toEqual(receipts);
    expect(applyCommand(state, approval, other, approvedAt).state.stock).toEqual(state.stock);
  },
);

test.each([false, true])(
  'conserva un reparto histórico contabilizado en la fecha de aprobación, varias tandas=%s',
  (split) => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const secondAt = '2026-10-24T17:00:00.000Z';
    const historicalAt = '2026-10-25T17:00:00.000Z';
    const bQuantity = split ? 3 : 2;
    const [a, b] = state.sizes.map(({ id }) => 'package:' + id);
    const line = (article: string, quantity: number) => ({ article, quantity, unitCost: 1000 });
    state = run(
      state,
      'create_shipment',
      {
        from: 'Medellín',
        supplier: 'Compra ficticia',
        paidWith: 'treasury',
        locationId: ids.location,
        items: [line(a, 5), line(b, bQuantity)],
      },
      admin,
    ).state;
    const shipmentId = state.shipments[0].id;
    state = atCommand(
      state,
      'v4',
      {
        action: 'receive',
        shipmentId,
        lines: { [a]: { good: split ? 1 : 5, missing: 'later' }, [b]: { good: bQuantity } },
      },
      admin,
      after,
    ).state;
    if (split) {
      state = atCommand(
        state,
        'v4',
        { action: 'receive', shipmentId, lines: { [a]: { good: 4 } } },
        admin,
        secondAt,
      ).state;
    }
    const approve = (items: ReturnType<typeof line>[], version: number, at: string) => {
      const proposal = atCommand(
        state,
        'v4',
        {
          action: 'correct_expense',
          expenseId: state.expenses[0].id,
          operation: 'edit',
          version,
          reason: 'Edición ficticia de otra línea',
          items,
        },
        admin,
        at,
      );
      state = atCommand(
        proposal.state,
        'resolve_change',
        {
          requestId: proposal.result.referenceId,
          approve: true,
          inventoryTiming: 'original',
          expenseCountEffects: [],
        },
        other,
        at,
      ).state;
    };
    const received = structuredClone(state.receipts);
    approve([line(a, 4), line(b, bQuantity)], 0, historicalAt);
    // Recreate the historical debit/re-credit posted under the shipment, not a receipt review.
    const reversal = state.stock.find(
      (row) => row.referenceId === shipmentId && row.article === a && row.quantity === -1,
    )!;
    const receiptDebits = split
      ? [
          { at: after, quantity: -1 },
          { at: secondAt, quantity: -4 },
        ]
      : [{ at: after, quantity: -5 }];
    state.stock = state.stock.filter((row) => row.id !== reversal.id);
    for (const debit of receiptDebits) {
      state.stock.push({ ...reversal, ...debit, id: crypto.randomUUID() });
    }
    state.stock.push({
      ...reversal,
      id: crypto.randomUUID(),
      at: historicalAt,
      reason: 'expense_purchase',
      quantity: 4,
    });
    const stockLength = state.stock.length;
    approve([line(a, 4), line(b, bQuantity - 1)], 1, '2026-10-26T18:00:00.000Z');
    expect(
      state.stock.slice(stockLength).map(({ article, quantity, at }) => [article, quantity, at]),
    ).toEqual([[b, -1, after]]);
    expect(stockBalances(state)).toMatchObject({ [a]: 4, [b]: bQuantity - 1 });
    expect(
      state.stock.find(
        (row) => row.referenceId === shipmentId && row.article === a && row.at === historicalAt,
      )?.quantity,
    ).toBe(4);
    expect(state.receipts).toEqual(received);
  },
);
