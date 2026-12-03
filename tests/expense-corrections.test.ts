import { describe, expect, it } from 'vitest';
import { admin, cashier, cmd, fixture, ids, NOW, other, run, support } from './support/fixture.ts';
import { applyCommand, cashExpected, locationBalance, stockBalances } from '../src/domain/engine.ts';
import {
  expenseCountEffects,
  planExpenseCorrection,
  purchaseAdjustedCount,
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
        const reverse = run(
          final,
          'v4',
          correction(final.expenses[0], 'to_expense', { category: 'Aseo' }),
          admin,
        );
        const undone = decide(reverse.state, reverse.result.referenceId!, true).state;
        expect(undone.shipments[0].status).toBe('voided');
        expect(undone.expenses[0].shipmentId).toBeUndefined();
        expect(stockBalances(undone)[article]).toBe(0);
        expect(purchasePlan(undone, NOW).rows.find((r) => r.id === article)).toMatchObject({
          balance: 0,
          unitCost: null,
        });
        expect(undone.stock.filter((row) => row.reason === 'purchase_reversal')).toHaveLength(1);
        expect(cashExpected(undone, ids.shift, countAt)).toBe(10000);
      },
    );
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
