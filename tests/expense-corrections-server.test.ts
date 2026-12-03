import { expect, it } from 'vitest';
import { cashExpected, stockBalances } from '../src/domain/engine.ts';
import { expenseCountEffects, planExpenseCorrection } from '../src/domain/expense-correction.ts';
import { createGateway } from '../src/server/gateway.ts';
import type { Actor, Command, Expense, Result } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, other } from './support/fixture.ts';

it('persiste una sola propuesta y un solo ingreso al concurrir y reintentar desde clientes distintos', async () => {
  const root = await PgBackend.create();
  try {
    const branchId = (await root.platform(admin.id, 'access')).legacyBranchId;
    const store = root.forBranch(branchId);
    const initial = (await store.load()).state;
    const article = 'package:' + initial.sizes[0].id;
    const expense: Expense = {
      id: crypto.randomUUID(),
      by: cashier.id,
      at: '2026-10-23T15:00:00.000Z',
      category: 'Otros',
      amount: 10000,
      source: 'cash',
      shiftId: ids.shift,
      supplier: 'Paquetes de prueba',
      notes: 'Soporte',
      status: 'approved',
      approvedBy: admin.id,
    };
    await root.db.query('insert into public.expenses(id,branch_id,data) values($1,$2,$3)', [
      expense.id,
      branchId,
      expense,
    ]);
    const countId = crypto.randomUUID();
    const baselineAt = '2026-10-23T15:30:00.000Z';
    await root.db.query('insert into public.counts(id,branch_id,data) values($1,$2,$3)', [
      countId,
      branchId,
      {
        id: countId,
        kind: 'audit',
        global: true,
        at: baselineAt,
        receivedAt: baselineAt,
        by: admin.id,
        items: { [article]: 0 },
        expectedItems: { [article]: 0 },
        differences: { [article]: 0 },
        stockEventIds: [],
        notes: 'Referencia ficticia',
      },
    ]);
    await root.db.query('update public.settings set data=data||$1 where branch_id=$2', [
      {
        v4Enabled: true,
        rehearsalBaseline: { countId, at: baselineAt, by: admin.id },
        v4: { telegram: { enabled: true } },
      },
      branchId,
    ]);
    await root.db.query('update public.shifts set data=data||$1 where id=$2', [
      { status: 'closed', closedAt: NOW },
      ids.shift,
    ]);
    const gateway = createGateway({ backend: root, now: () => new Date(NOW), allowedOrigins: [] });
    const post = async (actor: Actor, command: Command) => {
      const response = await gateway(
        new Request('http://localhost/dexter/commands', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + actor.id,
            'x-device-id': actor.deviceId,
            'x-device-token': 'test-device-token',
            'x-branch-id': branchId,
          },
          body: JSON.stringify({ commands: [command] }),
        }),
      );
      const parsed = await response.json();
      expect(response.status, JSON.stringify(parsed)).toBe(200);
      return parsed.results[0] as Result;
    };
    const payload = {
      action: 'correct_expense',
      operation: 'to_purchase',
      expenseId: expense.id,
      version: 0,
      category: 'Vasos y desechables',
      items: [{ article, quantity: 2, unitCost: 5000 }],
      reason: 'Ejemplo de corrección',
    };
    const first = cmd('v4', payload, admin, { branchId });
    const second = cmd('v4', payload, admin, { branchId });
    const proposals = await Promise.all([post(admin, first), post(admin, second)]);
    expect(proposals.filter((row) => row.status === 'accepted')).toHaveLength(1);
    const pending = (await store.load()).state;
    const proposal = pending.requests.find((row) => row.change?.expenseCorrection)!;
    expect(proposal.status).toBe('pending');
    expect(pending.expenses.find((row) => row.id === expense.id)?.shipmentId).toBeUndefined();
    const expectedCash = cashExpected(pending, ids.shift);

    const counts = expenseCountEffects(pending, planExpenseCorrection(pending, payload, NOW));
    const approvalPayload = {
      requestId: proposal.id,
      approve: true,
      inventoryTiming: 'original',
      expenseCountEffects: counts,
    };
    const approval = cmd('resolve_change', approvalPayload, other, { branchId });
    const otherAttempt = cmd('resolve_change', approvalPayload, other, { branchId });
    const results = await Promise.all([post(other, approval), post(other, otherAttempt)]);
    expect(results.filter((row) => row.status === 'accepted')).toHaveLength(1);
    const accepted = results[0].status === 'accepted' ? approval : otherAttempt;
    expect((await post(other, accepted)).status).toBe('accepted');
    const final = (await store.load()).state;
    expect(final.shifts[0].status).toBe('closed');
    expect(final.requests.find((row) => row.id === proposal.id)?.status).toBe('approved');
    expect(final.stock.filter((row) => row.reason === 'expense_purchase')).toHaveLength(1);
    expect(stockBalances(final)[article]).toBe((stockBalances(pending)[article] ?? 0) + 2);
    const aggregate = (await store.security('telegram_context', { at: NOW })).forecast;
    expect(aggregate.balances[article]).toBe(stockBalances(final)[article]);
    expect(cashExpected(final, ids.shift)).toBe(expectedCash);

    const old = cmd(
      'expense',
      {
        source: 'treasury',
        locationId: ids.location,
        category: 'Aseo',
        amount: 2000,
        supplier: 'Cliente anterior',
        notes: 'Registro en cola',
      },
      admin,
      { branchId },
    );
    const legacy = await post(admin, old);
    expect(legacy.status, legacy.message).toBe('accepted');
    expect((await post(admin, old)).status).toBe('accepted');
    expect(
      (await store.load()).state.expenses.filter((row) => row.supplier === 'Cliente anterior'),
    ).toHaveLength(1);
  } finally {
    await root.db.close();
  }
}, 60000);
