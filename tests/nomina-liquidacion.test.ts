import { expect, test } from 'vitest';
import { applyCommand, redactState } from '../src/domain/engine.ts';
import {
  paidInMonth,
  payrollData,
  payrollWeeks,
  weekLines,
  type PayrollLine,
} from '../src/domain/payroll.ts';
import { weekDates, type DraftDay } from '../src/domain/payroll-plan.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, other, support } from './support/fixture.ts';

const now = '2027-01-04T16:00:00.000Z';
const week = '2026-12-28';
const sunday = '2027-01-03';
const second: Actor = {
  ...cashier,
  id: '10000000-0000-4000-8000-000000000007',
  name: 'Segunda caja',
  username: 'caja2',
};
const third = { ...admin, id: ids.third, name: 'Tercer administrador' };
const profiles = [admin, other, third, cashier, second, support];
const access = { profiles, devices: [] };
const run = (state: State, payload: Record<string, unknown>, actor: Actor = admin, at = now) =>
  applyCommand(state, cmd('payroll', payload, actor, { at }), actor, at, access);

type Shift = DraftDay['shifts'][number];
const morning = (personId: string): Shift => ({ personId, kind: 'morning', start: '13:00', end: '17:00' });
const night = (personId: string, end = '00:30'): Shift => ({ personId, kind: 'night', start: '16:30', end });
function plan(target: string, shifts: Shift[][]): DraftDay[] {
  return weekDates(target).map((date, index) => ({
    date,
    closed: !shifts[index]?.length,
    reason: '',
    shifts: shifts[index] ?? [],
  }));
}
/** Apertura de caja con horas de Colombia: `day` y `from` locales, `to` puede pasar de medianoche. */
function register(state: State, personId: string, day: string, from: string, to?: string) {
  const at = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();
  const opened = at(day, from);
  const next = new Date(Date.parse(day + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
  state.shifts.push({
    id: crypto.randomUUID(),
    cashierId: personId,
    deviceId: ids.device,
    status: to ? 'closed' : 'open',
    requestedAt: opened,
    openedAt: opened,
    ...(to ? { closedAt: at(to < from ? next : day, to) } : {}),
    base: 0,
    openingSkipped: false,
  });
}
function scenario() {
  let state = run(fixture(), {
    action: 'publish_week',
    week,
    version: 0,
    days: plan(week, [
      [morning(cashier.id), night(second.id)],
      [morning(second.id), night(cashier.id)],
      [morning(support.id), night(cashier.id)],
      [morning(cashier.id), night(second.id)],
      [night(cashier.id, '01:30')],
    ]),
  }).state;
  register(state, cashier.id, '2026-12-28', '12:58', '17:02');
  register(state, second.id, '2026-12-28', '17:05', '00:40');
  register(state, cashier.id, '2026-12-29', '13:00', '17:00');
  register(state, cashier.id, '2026-12-29', '17:00', '00:35');
  register(state, cashier.id, '2026-12-31', '13:00', '17:00');
  register(state, second.id, '2026-12-31', '17:00', '00:30');
  register(state, second.id, '2027-01-01', '10:00', '12:30');
  register(state, cashier.id, '2027-01-01', '16:30', '01:40');
  state = structuredClone(state);
  return state;
}
const view = (lines: PayrollLine[]) =>
  lines.map((line) => [
    line.date.slice(5),
    line.name,
    line.amount,
    line.shifts!.map((shift) => shift.status + ' ' + shift.text).join(' | '),
  ]);
const noted = (lines: PayrollLine[]) =>
  lines.map((line) => ({
    ...line,
    note: line.shifts!.some((shift) => ['cover', 'missing', 'extra'].includes(shift.status))
      ? 'Revisado con el equipo'
      : '',
  }));

test('la liquidación de la semana cruza lo programado con quién abrió la caja', () => {
  const state = scenario();
  const lines = weekLines(state, profiles, week, sunday, now);
  expect(view(lines)).toEqual([
    ['12-28', 'Caja de prueba', 30000, 'ok Abrió 12:58 pm · cerró 5:02 pm'],
    ['12-28', 'Segunda caja', 60000, 'ok Abrió 5:05 pm · cerró 12:40 am'],
    [
      '12-29',
      'Caja de prueba',
      90000,
      'cover Cubrió a Segunda · abrió 1 pm · cerró 5 pm | ok Abrió 5 pm · cerró 12:35 am',
    ],
    ['12-29', 'Segunda caja', 0, 'missing Lo cubrió Caja de prueba'],
    ['12-30', 'Apoyo de prueba', 30000, 'unverified No abre caja: se toma lo programado'],
    ['12-30', 'Caja de prueba', 0, 'missing No se abrió la caja'],
    ['12-31', 'Caja de prueba', 30000, 'ok Abrió 1 pm · cerró 5 pm'],
    ['12-31', 'Segunda caja', 60000, 'ok Abrió 5 pm · cerró 12:30 am'],
    ['01-01', 'Caja de prueba', 80000, 'ok Abrió 4:30 pm · cerró 1:40 am'],
    ['01-01', 'Segunda caja', 30000, 'extra Abrió 10 am · cerró 12:30 pm'],
  ]);
  expect(
    lines.find((line) => line.date === '2027-01-01' && line.personId === second.id)?.shifts?.[0],
  ).toMatchObject({
    kind: 'morning',
    plan: 'No estaba programado',
  });
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(410000);
  expect(lines.filter((line) => line.date === '2026-12-29' && line.personId === second.id)[0]).toMatchObject({
    worked: false,
    defaultAmount: 0,
  });
});

test('pide nota donde no coincide, paga lo aprobado y cada quien ve solo su pago', () => {
  let state = scenario();
  const lines = weekLines(state, profiles, week, sunday, now);
  const submission = { action: 'submit', from: week, to: sunday, source: ids.location };
  expect(() => run(state, { ...submission, lines }, other)).toThrow(
    'Escribe una nota donde lo que pasó no coincide con lo programado.',
  );
  const ready = noted(lines);
  const changed = ready.map((line) =>
    line.date === '2026-12-31' && line.personId === cashier.id ? { ...line, amount: 35000 } : line,
  );
  expect(() => run(state, { ...submission, lines: changed }, other)).toThrow(/valor distinto al sugerido/);
  const unpaid = ready.map((line) =>
    line.date === '2026-12-28' && line.personId === cashier.id ? { ...line, worked: false, amount: 0 } : line,
  );
  expect(() => run(state, { ...submission, lines: unpaid }, other)).toThrow(/valor distinto al sugerido/);

  expect(payrollWeeks(state, profiles, now).map(({ key, status, total }) => [key, status, total])).toEqual([
    ['week:2026-12-28', 'due', 410000],
    ['week:2027-01-04', 'open', 0],
  ]);
  const sent = run(state, { ...submission, lines: ready }, other);
  state = sent.state;
  const liquidation = payrollData(state).liquidations[0];
  expect(liquidation.status).toBe('pending');
  expect(
    liquidation.lines.find((line) => line.personId === second.id && line.date === '2027-01-01'),
  ).toMatchObject({
    defaultAmount: 30000,
    note: 'Revisado con el equipo',
    shifts: [{ status: 'extra', kind: 'morning' }],
  });
  expect(payrollWeeks(state, profiles, now).map(({ status, total }) => [status, total])).toEqual([
    ['pending', 410000],
    ['open', 0],
  ]);

  state = run(
    state,
    { action: 'approve', liquidationId: liquidation.id, version: liquidation.version },
    third,
  ).state;
  const payments = state.expenses.filter((expense) => expense.payroll);
  expect(payments.map((expense) => [expense.supplier, expense.amount])).toEqual(
    expect.arrayContaining([
      ['Caja de prueba', 230000],
      ['Segunda caja', 150000],
      ['Apoyo de prueba', 30000],
    ]),
  );
  expect(JSON.stringify(payments.map((expense) => expense.payroll))).not.toContain('shifts');
  expect(payrollWeeks(state, profiles, now)[0]).toMatchObject({
    status: 'paid',
    total: 410000,
    weekly: true,
  });
  expect(paidInMonth(state, '2027-01')).toEqual({ total: 410000, days: ['2027-01-04'] });
  expect(paidInMonth(state, '2026-12').total).toBe(0);

  const own = redactState(state, cashier, now).ownPayrollSchedule!;
  expect(own.payments).toEqual([
    {
      liquidationId: liquidation.id,
      from: week,
      to: sunday,
      paidOn: '2027-01-04',
      total: 230000,
      days: [
        { date: '2026-12-28', amount: 30000, note: '' },
        { date: '2026-12-29', amount: 90000, note: 'Revisado con el equipo' },
        { date: '2026-12-31', amount: 30000, note: '' },
        { date: '2027-01-01', amount: 80000, note: '' },
      ],
    },
  ]);
  const helper = redactState(state, support, now).ownPayrollSchedule!;
  expect(helper.payments?.map((payment) => payment.total)).toEqual([30000]);
  expect(JSON.stringify(helper)).not.toContain('Caja de prueba');
  expect(weekLines(state, profiles, week, sunday, now).filter((line) => line.worked)).toEqual([]);
});

test('la semana en curso sale como estimado y no se envía mientras haya un turno abierto', () => {
  const next = '2027-01-04';
  let state = run(fixture(), {
    action: 'publish_week',
    week: next,
    version: 0,
    days: plan(next, [[morning(cashier.id), night(second.id)], [night(cashier.id)]]),
  }).state;
  const current = payrollWeeks(state, profiles, now).at(-1)!;
  expect(current).toMatchObject({ key: 'week:' + next, status: 'open', total: 150000 });
  expect(
    weekLines(state, profiles, next, '2027-01-10', now).flatMap((line) =>
      line.shifts!.map((shift) => shift.status),
    ),
  ).toEqual(['future', 'future', 'future']);

  state = run(state, {
    action: 'publish_week',
    week,
    version: 0,
    days: plan(week, [[], [], [], [], [], [], [night(cashier.id, '01:30')]]),
  }).state;
  register(state, cashier.id, sunday, '16:30');
  const lateNight = '2027-01-04T05:45:00.000Z';
  const lines = weekLines(state, profiles, week, sunday, lateNight);
  expect(lines.map((line) => line.shifts!.map((shift) => shift.status + ' ' + shift.text))).toEqual([
    ['now Abrió 4:30 pm · en turno'],
  ]);
  expect(() =>
    run(state, { action: 'submit', from: week, to: sunday, source: ids.location, lines }, other, lateNight),
  ).toThrow('Espera a que termine el último turno para enviar la liquidación.');
});
