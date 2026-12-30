import { expect, test } from 'vitest';
import { dashboardData } from '../src/domain/dashboard.ts';
import { applyCommand, cashExpected, locationBalance, redactState } from '../src/domain/engine.ts';
import { outlaysByOrigin } from '../src/domain/financial-month.ts';
import { payrollData, payrollProposal } from '../src/domain/payroll.ts';
import type { Actor, Command, Result, State } from '../src/domain/types.ts';
import { payrollExportRows } from '../src/lib/payroll-files.ts';
import { v4ExportRows } from '../src/lib/v4-export.ts';
import { createGateway } from '../src/server/gateway.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, fixture, ids, other, support } from './support/fixture.ts';

const now = '2027-01-04T16:00:00.000Z';
const access = { profiles: [admin, other, cashier, support], devices: [] };
const run = (state: State, payload: Record<string, unknown>, actor = admin) =>
  applyCommand(state, cmd('payroll', payload, actor, { at: now }), actor, now, access);
const from = '2026-12-28';
const to = '2027-01-03';
const lines = [
  { personId: cashier.id, date: from, worked: true, amount: 30000, note: 'Medio turno' },
  { personId: support.id, date: '2027-01-01', worked: true, amount: 100000, note: '10 horas' },
];

test('programa varias personas, copia los días y entrega a cada empleado solo su horario', () => {
  let state = fixture();
  const saturday = '2027-01-09';
  for (const personId of [cashier.id, support.id])
    state = run(state, { action: 'schedule', date: saturday, personId, scheduled: true }).state;
  state = run(state, {
    action: 'schedule',
    date: now.slice(0, 10),
    personId: cashier.id,
    scheduled: true,
  }).state;
  state = run(state, { action: 'copy_week', week: '2027-01-11' }).state;
  state = run(state, { action: 'schedule', date: saturday, personId: support.id, scheduled: false }).state;
  const staff = redactState(state, support);
  expect(staff.settings[0].payroll).toBeUndefined();
  expect(staff.ownPayrollSchedule?.days).toEqual([
    { date: saturday, scheduled: false, changed: true },
    { date: '2027-01-16', scheduled: true, changed: false },
  ]);
  expect(redactState(staff, cashier).ownPayrollSchedule?.days).toEqual([]);
  expect(payrollData(state).scheduleHistory[0]).toMatchObject({
    date: saturday,
    scheduled: true,
    defaultAmount: 80000,
  });
  expect(() => run(state, { action: 'rates', rates: [1, 2, 3, 4, 5, 6, 7] }, support)).toThrow(
    /administrador/,
  );
});

test('el pago sale al aprobar y los costos y exportes siguen los días trabajados, conservando gastos antiguos', () => {
  let state = fixture();
  state.locations[0].openingBalance = 500000;
  state.expenses.push({
    id: crypto.randomUUID(),
    category: 'Personal fijo (salario)',
    source: 'treasury',
    locationId: ids.location,
    amount: 5000,
    supplier: 'Gasto histórico',
    notes: '',
    status: 'approved',
    by: admin.id,
    at: '2026-12-30T16:00:00.000Z',
  });
  state = run(state, { action: 'schedule', date: from, personId: cashier.id, scheduled: true }).state;
  // El cajero abrió la caja ese día: la liquidación lo propone como programado.
  state.shifts.push({
    id: crypto.randomUUID(),
    cashierId: cashier.id,
    deviceId: cashier.deviceId,
    status: 'closed',
    requestedAt: '2026-12-28T18:00:00.000Z',
    openedAt: '2026-12-28T18:00:00.000Z',
    closedAt: '2026-12-29T04:00:00.000Z',
    base: 0,
    openingSkipped: false,
  });
  expect(payrollProposal(state, '2027-01-04')).toEqual({ from, to });
  const submission = { action: 'submit', from, to, source: ids.location, lines };
  expect(() => run(state, { ...submission, lines: [{ ...lines[0], note: '' }] })).toThrow(/nota/);
  const saved = run(state, { ...submission, action: 'save' }, other);
  const liquidationId = saved.result.referenceId!;
  const request = { ...submission, liquidationId, version: 1 };
  state = run(saved.state, request, other).state;
  expect(state.notifications.at(-1)?.text).toMatch(
    /^Liquidación de nómina por aprobar: 2026-12-28–2027-01-03 · \$\s*130\.000\.$/,
  );
  expect(state.notifications.at(-1)?.text).not.toContain(cashier.name);
  const approval = { action: 'approve', liquidationId, version: 2 };
  expect(() => run(state, approval, admin)).toThrow(/otro administrador/);
  expect(() => run(state, approval, other)).toThrow(/otro administrador/);
  const third = { ...admin, id: ids.third };
  state = run(state, { ...approval, action: 'reject', reason: 'Verificar viernes' }, third).state;
  expect(payrollData(state).liquidations[0]).toMatchObject({
    status: 'draft',
    rejections: [{ reason: 'Verificar viernes' }],
  });
  state = run(state, { ...request, version: 3 }, other).state;
  state = run(state, { ...approval, version: 4 }, third).state;
  expect(locationBalance(state, ids.location)).toBe(365000);
  expect(locationBalance(state, ids.location, { before: '2027-01-01T05:00:00.000Z', month: '2026-12' })).toBe(
    495000,
  );
  expect(state.expenses.filter((e) => e.payroll).map(({ at, amount }) => ({ at, amount }))).toEqual([
    { at: now, amount: 30000 },
    { at: now, amount: 100000 },
  ]);
  expect(dashboardData(state, { from, to: '2026-12-31', shiftId: '' }).expenses).toBe(35000);
  expect(dashboardData(state, { from: '2027-01-01', to, shiftId: '' }).expenses).toBe(100000);
  expect(outlaysByOrigin(state, '2026-12')[0]?.expenses).toBe(35000);
  expect(outlaysByOrigin(state, '2027-01')[0]?.expenses).toBe(100000);
  expect(
    v4ExportRows(state, { from, to: '2026-12-31' }).gastos_clasificados.map((row) => row.amount),
  ).toEqual([5000, 30000]);
  expect(payrollExportRows(state).nomina_dias.map((day) => day.valor)).toEqual([30000, 100000]);
  expect(() => run(state, submission)).toThrow(/otro pago/);

  const expense = state.expenses.find((e) => e.payroll?.personId === cashier.id)!;
  const correction = {
    action: 'correct_expense',
    operation: 'edit',
    reason: 'El turno fue completo',
    version: 0,
    expenseId: expense.id,
    payrollDays: [{ ...expense.payroll!.days[0], amount: 60000, note: '' }],
  };
  state.settings[0].v4Enabled = true;
  const proposed = applyCommand(state, cmd('v4', correction, other, { at: now }), other, now, access);
  const requestId = proposed.result.referenceId!;
  const fixed = applyCommand(
    proposed.state,
    cmd('resolve_change', { requestId, approve: true }, third, { at: now }),
    third,
    now,
  );
  expect(dashboardData(fixed.state, { from, to: '2026-12-31', shiftId: '' }).expenses).toBe(65000);
  expect(fixed.state.requests.find(({ id }) => id === requestId)?.change?.before).toMatchObject({
    expense: { amount: 30000 },
  });

  for (const category of ['Personal fijo (salario)', 'Personal por días (apoyo)', 'Nómina'])
    expect(() =>
      applyCommand(
        state,
        cmd(
          'expense',
          {
            source: 'treasury',
            locationId: ids.location,
            amount: 1000,
            supplier: 'Prueba',
            notes: 'Prueba',
            category,
          },
          admin,
          { at: now },
        ),
        admin,
        now,
      ),
    ).toThrow(/Nómina/);
});

test('el servidor persiste una sola salida de caja y oculta el detalle al sincronizar como caja', async () => {
  const root = await PgBackend.create();
  try {
    const branchId = (await root.platform(admin.id, 'access')).legacyBranchId;
    const store = root.forBranch(branchId);
    const gateway = createGateway({ backend: root, now: () => new Date(now), allowedOrigins: [] });
    const headers = (actor: Actor) => ({
      'content-type': 'application/json',
      authorization: 'Bearer ' + actor.id,
      'x-device-id': actor.deviceId,
      'x-device-token': 'test-device-token',
      'x-branch-id': branchId,
    });
    const post = async (actor: Actor, command: Command) => {
      const response = await gateway(
        new Request('http://localhost/dexter/commands', {
          method: 'POST',
          headers: headers(actor),
          body: JSON.stringify({ commands: [command] }),
        }),
      );
      const parsed = await response.json();
      expect(response.status, JSON.stringify(parsed)).toBe(200);
      return parsed.results[0] as Result;
    };
    const command = (actor: Actor, payload: Record<string, unknown>) =>
      cmd('payroll', payload, actor, { at: now, branchId, shiftId: undefined });
    const before = cashExpected((await store.load()).state, ids.shift);
    const submitted = await post(
      admin,
      command(admin, {
        action: 'submit',
        from,
        to,
        source: 'cash:' + ids.shift,
        lines: [{ ...lines[0], amount: 10000 }],
      }),
    );
    expect(submitted.status, submitted.message).toBe('accepted');
    const pay = command(other, { action: 'approve', liquidationId: submitted.referenceId, version: 1 });
    const paid = await post(other, pay);
    expect(paid.status, paid.message).toBe('accepted');
    expect((await post(other, pay)).status).toBe('accepted');
    const current = (await store.load()).state;
    expect(current.expenses.filter((expense) => expense.payroll)).toHaveLength(1);
    expect(cashExpected(current, ids.shift)).toBe(before - 10000);
    const staff = await gateway(
      new Request('http://localhost/dexter/snapshot', { headers: headers(cashier) }),
    );
    expect(staff.status).toBe(200);
    const { state } = await staff.json();
    expect(state.settings[0].payroll).toBeUndefined();
    expect(
      state.expenses.some((row: Record<string, unknown>) => row.payroll || row.notes === 'Medio turno'),
    ).toBe(false);
  } finally {
    await root.db.close();
  }
});
