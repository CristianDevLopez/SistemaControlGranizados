import { describe, expect, it } from 'vitest';
import { admin, cashier, cmd, fixture, ids, NOW, other, run, support } from './support/fixture.ts';
import { applyCommand, cashExpected, locationBalance, stockBalances } from '../src/domain/engine.ts';
import {
  expenseCountEffects,
  planExpenseCorrection,
  purchaseAdjustedCount,
  purchaseContributions,
} from '../src/domain/expense-correction.ts';
import type { Expense, State } from '../src/domain/types.ts';
import { purchasePlan } from '../src/domain/purchase-plan.ts';
import { adminRequests } from '../src/domain/requests.ts';
import { v4ExportRows } from '../src/lib/v4-export.ts';

const at = '2026-10-23T14:30:00.000Z';
const countAt = '2026-10-23T15:30:00.000Z';

export function closedExpenseSample(cash = true) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  const expense: Expense = {
    id: crypto.randomUUID(),
    by: cash ? cashier.id : admin.id,
    at,
    category: cash ? 'Otros' : 'Personal fijo (salario)',
    amount: cash ? 10000 : 590000,
    source: cash ? 'cash' : 'treasury',
    shiftId: cash ? ids.shift : undefined,
    locationId: cash ? undefined : ids.location,
    supplier: cash ? 'Compra ficticia de vasos' : 'Nómina ficticia',
    notes: 'Pago de prueba',
    status: 'approved',
    approvedBy: other.id,
    businessDate: '2026-10-23',
  };
  state.expenses.push(expense);
  const article = 'package:' + state.sizes[0].id;
  const countId = crypto.randomUUID();
  state.counts.push({
    id: countId,
    kind: 'closing',
    at: countAt,
    cutoffAt: countAt,
    by: cashier.id,
    shiftId: ids.shift,
    notes: 'Conteo ficticio',
    expectedItems: { [article]: 0 },
    items: { [article]: 0 },
    differences: { [article]: 0 },
    cash: cash ? 10000 : 20000,
    expectedCash: cash ? 10000 : 20000,
    difference: 0,
  });
  Object.assign(state.shifts[0], {
    status: 'closed',
    closedAt: countAt,
    closingCountId: countId,
    closingReview: { status: 'approved', countId, by: other.id, at: countAt },
  });
  return { state, expense, article, countId };
}
function correction(expense: Expense, operation: string, fields: Record<string, unknown> = {}) {
  return {
    action: 'correct_expense',
    operation,
    expenseId: expense.id,
    version: expense.correctionVersion ?? 0,
    reason: 'Corrección de prueba con soporte',
    ...fields,
  };
}
function decide(state: State, requestId: string, approve: boolean, fields: Record<string, unknown> = {}) {
  return run(state, 'resolve_change', { requestId, approve, ...fields }, other);
}

describe('correcciones aprobadas de compras y gastos', () => {
  it('A-18 y A-20 conservan las unidades y los faltantes al corregir tamaños presentes y nuevos por tandas', () => {
    let state = fixture();
    state.settings[0].v4Enabled = true;
    const [original, incomplete, replacement, additional] = state.sizes
      .slice(0, 4)
      .map((row) => 'package:' + row.id);
    const line = (article: string, quantity: number) => ({ article, quantity, unitCost: 1000 });
    const registered = run(
      state,
      'create_shipment',
      {
        from: 'Medellín',
        paidWith: 'treasury',
        locationId: ids.location,
        supplier: 'Tienda ficticia',
        items: [line(original, 10), line(incomplete, 4)],
      },
      admin,
    );
    state = registered.state;
    const shipmentId = registered.result.referenceId!;
    const earlier = '2026-10-23T16:30:00.000Z';
    const later = '2026-10-23T17:30:00.000Z';
    for (const [at, good, otherGood, missing] of [
      [earlier, 3, 2, 'later'],
      [later, 7, 0, 'lost'],
    ] as const) {
      const receipt = cmd(
        'v4',
        {
          action: 'receive',
          shipmentId,
          notes: 'Entrega parcial de prueba',
          lines: { [original]: { good, missing: 'later' }, [incomplete]: { good: otherGood, missing } },
        },
        admin,
        { at },
      );
      state = applyCommand(state, receipt, admin, at).state;
    }
    const last = state.receipts.at(-1)!;
    const review = cmd(
      'v4',
      {
        action: 'review_receipt',
        receiptId: last.id,
        article: incomplete,
        good: 0,
        notes: 'Dos paquetes faltaron',
      },
      other,
      { at: later },
    );
    state = applyCommand(state, review, other, later).state;
    const receipts = structuredClone(state.receipts);
    const losses = structuredClone(state.requests.filter((row) => row.merma));
    const correct = (items: ReturnType<typeof line>[]) => {
      const at = '2026-10-23T19:00:00.000Z';
      const payload = correction(state.expenses[0], 'edit', { items });
      const proposed = applyCommand(state, cmd('v4', payload, admin, { at }), admin, at);
      const vote = cmd(
        'resolve_change',
        {
          requestId: proposed.result.referenceId,
          approve: true,
          expenseCountEffects: [],
        },
        other,
        { at },
      );
      state = applyCommand(proposed.state, vote, other, at).state;
      expect(applyCommand(state, vote, other, at).state.stock).toEqual(state.stock);
      const entries = purchaseContributions(state, state.shipments[0]);
      expect(
        [earlier, later].map((at) =>
          entries.filter((row) => row.at === at).reduce((sum, row) => sum + row.quantity, 0),
        ),
      ).toEqual([5, 7]);
    };

    correct([line(original, 6), line(incomplete, 4), line(replacement, 4)]);
    expect(stockBalances(state)).toMatchObject({ [original]: 6, [incomplete]: 2, [replacement]: 4 });
    correct([line(original, 4), line(incomplete, 6), line(replacement, 4)]);
    expect(stockBalances(state)).toMatchObject({ [original]: 4, [incomplete]: 4, [replacement]: 4 });
    correct([line(original, 3), line(incomplete, 5), line(replacement, 4), line(additional, 2)]);
    expect(stockBalances(state)).toMatchObject({
      [original]: 3,
      [incomplete]: 4,
      [replacement]: 4,
      [additional]: 1,
    });
    expect(state.receipts).toEqual(receipts);
    expect(state.requests.filter((row) => row.merma)).toEqual(losses);
  });

  it('devuelve $100.000 a la cuenta, con independencia, historial y mes contable original', () => {
    const { state, expense } = closedExpenseSample(false);
    const oldBalance = locationBalance(state, ids.location);
    const payload = correction(expense, 'edit', { amount: 490000, at: '2026-09-30T16:00:00.000Z' });
    const pending = run(state, 'v4', payload, admin);
    const key = pending.result.referenceId!;
    expect(pending.state.expenses[0]).toEqual(expense);
    expect(adminRequests(pending.state).find((item) => item.item.id === key)?.pending).toBe(true);
    expect(pending.state.notifications.at(-1)?.text).not.toContain(admin.name);
    expect(() => run(pending.state, 'resolve_change', { requestId: key, approve: true }, admin)).toThrow(
      /Otro administrador/,
    );
    const final = decide(pending.state, key, true).state;
    expect(locationBalance(final, ids.location) - oldBalance).toBe(100000);
    expect(final.expenses[0]).toMatchObject({
      amount: 490000,
      businessDate: '2026-10-23',
      at: '2026-09-30T16:00:00.000Z',
    });
    expect(final.requests[0].change).toMatchObject({
      before: { expense: { amount: 590000, by: admin.id } },
      after: { expense: { amount: 490000 } },
      proposedBy: { by: admin.id },
      votes: [{ by: other.id }],
    });
    const exported = v4ExportRows(final, { from: '2026-10-01', to: '2026-10-31' });
    expect(exported.correcciones_compras_gastos).toHaveLength(1);
    expect(exported.gastos_clasificados[0].businessDate).toBe('2026-10-23');
  });

  for (const timing of ['original', 'approval']) {
    it(
      'convierte $10.000 en dos paquetes con vigencia ' +
        timing +
        ' sin cambiar caja y revierte una sola vez',
      () => {
        const { state, expense, article, countId } = closedExpenseSample();
        const count = state.counts[0];
        state.settings[0].rehearsalBaseline = { at: count.at, countId, by: admin.id };
        const options = {
          category: 'Vasos y desechables',
          items: [{ article, quantity: 2, unitCost: 5000 }],
        };
        expect(() =>
          run(
            state,
            'v4',
            correction(expense, 'to_purchase', {
              ...options,
              items: [{ article, quantity: 2, unitCost: 4000 }],
            }),
            admin,
          ),
        ).toThrow(/monto del gasto/);
        const payload = correction(expense, 'to_purchase', options);
        const pending = run(state, 'v4', payload, admin);
        const requestId = pending.result.referenceId!;
        expect(pending.state.stock).toEqual([]);
        expect(() => run(pending.state, 'v4', payload, admin)).toThrow(/corrección pendiente/);
        const counts = expenseCountEffects(pending.state, planExpenseCorrection(pending.state, payload, NOW));
        expect(counts).toEqual([{ countId, kind: 'closing', at: countAt, article, before: 0, after: -2 }]);
        if (timing === 'original')
          expect(() =>
            decide(pending.state, requestId, true, { inventoryTiming: timing, expenseCountEffects: [] }),
          ).toThrow(/arqueos cambiaron/);
        const approval = cmd(
          'resolve_change',
          { requestId, approve: true, inventoryTiming: timing, expenseCountEffects: counts },
          other,
        );
        const final = applyCommand(pending.state, approval, other, NOW).state;
        expect(final.shifts[0].status).toBe('closed');
        expect(cashExpected(final, ids.shift, countAt)).toBe(cashExpected(state, ids.shift, countAt));
        expect(final.stock.filter((row) => row.eventId === approval.id)).toHaveLength(1);
        expect(stockBalances(final)[article]).toBe(2);
        expect(purchasePlan(final, NOW).rows.find((r) => r.id === article)).toMatchObject({
          balance: 2,
          unitCost: 5000,
        });
        expect(purchaseAdjustedCount(final, count).differences?.[article]).toBe(
          timing === 'original' ? -2 : 0,
        );
        expect(v4ExportRows(final).gastos_clasificados).toHaveLength(0);
        expect(v4ExportRows(final).compras).toHaveLength(1);
        expect(applyCommand(final, approval, other, NOW).state.stock).toEqual(final.stock);
        const reversal = correction(final.expenses[0], 'to_expense', { category: 'Aseo' });
        const reverse = run(final, 'v4', reversal, admin);
        const undone = decide(reverse.state, reverse.result.referenceId!, true, {
          inventoryTiming: 'original',
          expenseCountEffects: expenseCountEffects(
            reverse.state,
            planExpenseCorrection(reverse.state, reversal, NOW),
          ),
        }).state;
        expect(undone.shipments[0].status).toBe('voided');
        expect(undone.expenses[0].shipmentId).toBeUndefined();
        expect(stockBalances(undone)[article]).toBe(0);
        expect(purchasePlan(undone, NOW).rows.find((r) => r.id === article)).toMatchObject({
          balance: 0,
          unitCost: null,
        });
        expect(undone.stock.filter((row) => row.reason === 'purchase_reversal')).toHaveLength(1);
        expect(purchaseAdjustedCount(undone, count).differences?.[article]).toBe(0);
        expect(cashExpected(undone, ids.shift, countAt)).toBe(10000);
      },
    );
  }

  for (const timing of ['original', 'approval'] as const) {
    it('reemplaza 16 oz por 12 oz con ingreso en ' + timing + ' y conserva caja y arqueo original', () => {
      const { state, expense, article, countId } = closedExpenseSample();
      const incorrect = 'package:' + state.sizes[1].id;
      const originalCount = state.counts[0];
      Object.assign(originalCount, {
        items: { [incorrect]: 0, [article]: 2 },
        expectedItems: { [incorrect]: 0, [article]: 0 },
        differences: { [incorrect]: 0, [article]: 2 },
      });
      state.settings[0].rehearsalBaseline = { at: originalCount.at, countId, by: admin.id };
      const convert = correction(expense, 'to_purchase', {
        category: 'Vasos y desechables',
        items: [{ article: incorrect, quantity: 2, unitCost: 5000 }],
      });
      const proposed = run(state, 'v4', convert, admin);
      const purchased = decide(proposed.state, proposed.result.referenceId!, true, {
        inventoryTiming: 'original',
        expenseCountEffects: expenseCountEffects(state, planExpenseCorrection(state, convert, NOW)),
      }).state;

      const edit = correction(purchased.expenses[0], 'edit', {
        items: [{ article, quantity: 2, unitCost: 5000 }],
      });
      expect(
        planExpenseCorrection(
          purchased,
          {
            ...edit,
            items: [{ article, quantity: 2, unitCost: 4000 }],
          },
          NOW,
        ).nextPurchase?.items[0],
      ).toMatchObject({ article, quantity: 2, unitCost: 5000 });
      const later = '2026-10-23T18:00:00.000Z';
      const propose = applyCommand(purchased, cmd('v4', edit, admin, { at: later }), admin, later);
      const plan = planExpenseCorrection(propose.state, edit, later);
      const effects = expenseCountEffects(propose.state, plan, timing);
      expect(effects.find((effect) => effect.article === incorrect)).toMatchObject({ before: -2, after: 0 });
      expect(effects.find((effect) => effect.article === article)?.after).toBe(
        timing === 'original' ? 0 : undefined,
      );
      const vote = (proof: unknown) =>
        applyCommand(
          propose.state,
          cmd(
            'resolve_change',
            {
              requestId: propose.result.referenceId,
              approve: true,
              inventoryTiming: timing,
              expenseCountEffects: proof,
            },
            other,
            { at: later },
          ),
          other,
          later,
        );
      expect(() => vote([])).toThrow(/vista previa/);
      const edited = vote(effects).state;
      expect(edited.counts).toEqual(purchased.counts);
      expect(edited.shipments[0]).toMatchObject({
        id: purchased.shipments[0].id,
        items: [{ article, quantity: 2, unitCost: 5000 }],
      });
      expect(edited.stock.slice(-2).map(({ article, at, quantity }) => ({ article, at, quantity }))).toEqual([
        { article: incorrect, at, quantity: -2 },
        { article, at: timing === 'original' ? at : later, quantity: 2 },
      ]);
      expect(stockBalances(edited)).toMatchObject({ [incorrect]: 0, [article]: 4 });
      expect(cashExpected(edited, ids.shift, countAt)).toBe(cashExpected(state, ids.shift, countAt));
      expect(purchaseAdjustedCount(edited, originalCount).differences).toEqual({
        [incorrect]: 0,
        [article]: timing === 'original' ? 0 : 2,
      });

      const remove = correction(edited.expenses[0], 'to_expense', { category: 'Aseo' });
      const finishAt = '2026-10-23T19:00:00.000Z';
      const removeRequest = applyCommand(edited, cmd('v4', remove, admin, { at: finishAt }), admin, finishAt);
      const removalPlan = planExpenseCorrection(removeRequest.state, remove, finishAt);
      const reversed = applyCommand(
        removeRequest.state,
        cmd(
          'resolve_change',
          {
            requestId: removeRequest.result.referenceId,
            approve: true,
            inventoryTiming: 'original',
            expenseCountEffects: expenseCountEffects(edited, removalPlan),
          },
          other,
          { at: finishAt },
        ),
        other,
        finishAt,
      ).state;
      expect(reversed.stock.at(-1)).toMatchObject({
        article,
        quantity: -2,
        at: timing === 'original' ? at : later,
      });
      expect(purchaseAdjustedCount(reversed, originalCount).differences).toEqual(originalCount.differences);
      expect(stockBalances(reversed)).toMatchObject({ [incorrect]: 0, [article]: 2 });
    });
  }

  it('anula un gasto aprobado sin reabrir el turno y conserva el original al rechazar', () => {
    const { state, expense } = closedExpenseSample();
    const payload = correction(expense, 'void');
    const pending = run(state, 'v4', payload, admin);
    const rejected = decide(pending.state, pending.result.referenceId!, false).state;
    expect(rejected.expenses).toEqual(state.expenses);
    expect(rejected.stock).toEqual(state.stock);
    const retry = run(rejected, 'v4', payload, admin);
    const final = decide(retry.state, retry.result.referenceId!, true).state;
    expect(final.shifts[0]).toMatchObject({
      status: 'closed',
      cashCorrections: [{ expenseId: expense.id, expected: 20000, difference: -10000 }],
    });
    expect(final.counts).toEqual(state.counts);
    expect(final.expenses[0].status).toBe('voided');
  });

  it('respeta la caja y cuentas de destino, los roles, la conexión y la versión vigente', () => {
    const { state, expense } = closedExpenseSample();
    const plan = correction(expense, 'edit', { source: 'treasury', locationId: ids.location, amount: 8000 });
    for (const actor of [cashier, support, { ...admin, online: false }])
      expect(() => run(state, 'v4', plan, actor)).toThrow();
    const proposal = run(state, 'v4', plan, other);
    expect(() =>
      run(proposal.state, 'resolve_change', { requestId: proposal.result.referenceId, approve: true }, admin),
    ).toThrow(/custodio/);
    const fresh = run(state, 'v4', plan, admin);
    const edited = structuredClone(fresh.state);
    edited.expenses[0].notes = 'Cambió después de solicitar';
    expect(() => decide(edited, fresh.result.referenceId!, true)).toThrow(/datos cambiaron/);
    expect(() => run(state, 'v4', { ...plan, version: 1 }, admin)).toThrow(/registro cambió/);
  });
});
