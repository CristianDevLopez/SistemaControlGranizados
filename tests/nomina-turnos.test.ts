import { expect, test } from 'vitest';
import { addDays } from '../src/domain/business-date.ts';
import { applyCommand, redactState } from '../src/domain/engine.ts';
import { payrollData, payrollProposal, scheduledPayrollLines } from '../src/domain/payroll.ts';
import {
  draftFromWeek,
  planWarnings,
  publishedWeek,
  shiftAmounts,
  shiftTemplate,
  weekDates,
  weekNeighbors,
  type DraftDay,
} from '../src/domain/payroll-plan.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, other, support } from './support/fixture.ts';

const now = '2027-01-04T16:00:00.000Z';
const week = '2027-01-04';
const access = { profiles: [admin, other, cashier, support], devices: [] };
const run = (state: State, payload: Record<string, unknown>, actor = admin, at = now) =>
  applyCommand(state, cmd('payroll', payload, actor, { at }), actor, at, access);

const morning = (personId: string) => ({ personId, kind: 'morning', start: '13:00', end: '17:00' });
const night = (personId: string, end = '00:30') => ({ personId, kind: 'night', start: '16:30', end });
function plan(target = week, change?: (days: DraftDay[]) => void) {
  const days: DraftDay[] = weekDates(target).map((date, index) => {
    const [opens, closes] = index % 2 ? [cashier.id, support.id] : [support.id, cashier.id];
    return {
      date,
      closed: false,
      reason: '',
      shifts: [morning(opens), night(closes, index >= 4 ? '01:30' : '00:30')] as DraftDay['shifts'],
    };
  });
  change?.(days);
  return days;
}
const publish = (state: State, days: DraftDay[], version = 0, target = week, actor = admin) =>
  run(state, { action: 'publish_week', week: target, version, days }, actor);

test('publica la semana entera con los valores de la configuración y avisa lo que no se puede publicar', () => {
  const state = fixture();
  expect(() =>
    publish(
      state,
      plan(week, (days) => {
        days[3].shifts[1].personId = '';
      }),
    ),
  ).toThrow(/Asigna una persona/);
  expect(() =>
    publish(
      state,
      plan(week, (days) => {
        days[0].shifts.push({
          ...night(days[0].shifts[0].personId),
          start: '15:00',
        } as DraftDay['shifts'][number]);
      }),
    ),
  ).toThrow(/se cruzan/);
  expect(() =>
    publish(
      state,
      plan(week, (days) => (days[1].shifts = [])),
    ),
  ).toThrow(/al menos un turno/);
  expect(() =>
    publish(
      state,
      plan(week, (days) => {
        days[2].shifts[0].end = '13:30';
      }),
    ),
  ).toThrow(/entre 1 y 14 horas/);
  expect(() => publish(state, plan(), 0, week, cashier)).toThrow(/administrador/);

  const days = plan(week, (days) => {
    days[4] = { ...days[4], closed: true, reason: 'Festivo' };
    days[5].shifts[1].end = '02:00';
    (days[5].shifts[1] as Record<string, unknown>).amount = 1;
  });
  const published = publishedWeek(payrollData(publish(state, days).state), week)!;
  expect(published.version).toBe(1);
  expect(published.days[4]).toEqual({ date: '2027-01-08', closed: true, reason: 'Festivo', shifts: [] });
  expect(published.days[0].shifts.map(({ name, amount }) => [name, amount])).toEqual([
    [support.name, 30000],
    [cashier.name, 60000],
  ]);
  expect(published.days[5].shifts[1]).toMatchObject({ end: '02:00', amount: 80000 });
  expect(published.changed).toEqual([]);
  expect(() => publish(publish(state, days).state, days, 0)).toThrow(/Otro administrador publicó/);
});

test('el empleado ve las semanas publicadas sin valores y el aviso de lo que le cambió', () => {
  const before = addDays(week, -7);
  let state = publish(fixture(), plan(before), 0, before).state;
  state = publish(state, plan()).state;
  const next = addDays(week, 7);
  state = publish(state, plan(next), 0, next).state;
  state = publish(
    state,
    plan(week, (days) => {
      days[3].shifts[0].personId = support.id;
      days[3].shifts[1].personId = cashier.id;
    }),
    1,
  ).state;
  const view = redactState(state, cashier, now);
  expect(view.settings[0].payroll).toBeUndefined();
  const own = view.ownPayrollSchedule!;
  expect(own.weeks?.map((item) => item.week)).toEqual([week, next]);
  expect(JSON.stringify(own.weeks)).not.toMatch(/amount|60000|80000|30000/);
  expect(own.weeks![0].days[0].shifts.map((shift) => shift.name)).toEqual([support.name, cashier.name]);
  expect(publishedWeek(payrollData(state), week)!.changed).toEqual(
    expect.arrayContaining([
      { personId: cashier.id, date: '2027-01-07' },
      { personId: support.id, date: '2027-01-07' },
    ]),
  );
  expect(publishedWeek(payrollData(state), week)!.changed).toHaveLength(2);
  expect(own.weeks![0].changed).toEqual(['2027-01-07']);
  expect(own.weeks![1].changed).toEqual([]);
  expect(redactState(state, cashier, '2027-02-01T16:00:00.000Z').ownPayrollSchedule?.weeks).toEqual([]);
});

test('la liquidación propone los turnos publicados y suma los dos turnos de una misma persona', () => {
  let state = fixture();
  const previous = addDays(week, -7);
  state = run(state, { action: 'schedule', date: previous, personId: cashier.id, scheduled: true }).state;
  state = run(state, {
    action: 'schedule',
    date: addDays(previous, 1),
    personId: support.id,
    scheduled: true,
  }).state;
  const days = plan(previous, (days) => {
    days[0].shifts = [morning(cashier.id), { ...night(cashier.id), start: '17:00' }] as DraftDay['shifts'];
    days[6] = { ...days[6], closed: true, shifts: [] };
  });
  state = publish(state, days, 0, previous).state;
  expect(payrollProposal(state, week)).toEqual({ from: previous, to: addDays(week, -1) });
  const lines = scheduledPayrollLines(state, access.profiles, previous, addDays(week, -1));
  expect(lines.find((line) => line.date === previous)).toMatchObject({
    personId: cashier.id,
    amount: 90000,
    defaultAmount: 90000,
  });
  expect(lines.filter((line) => line.date === previous)).toHaveLength(1);
  expect(
    lines.find((line) => line.date === addDays(previous, 1) && line.personId === support.id)?.amount,
  ).toBe(60000);
  expect(lines.some((line) => line.date === addDays(previous, 6))).toBe(false);
  expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(90000 + 3 * 90000 + 2 * 110000);
  const submitted = run(state, {
    action: 'submit',
    from: previous,
    to: addDays(week, -1),
    source: state.locations[0].id,
    lines,
  }).state;
  expect(payrollData(submitted).liquidations[0]).toMatchObject({ status: 'pending' });
  expect(
    payrollData(submitted).liquidations[0].lines.every((line) => line.amount === line.defaultAmount),
  ).toBe(true);
});

test('los horarios y valores nuevos valen para lo que se publique después', () => {
  let state = publish(fixture(), plan()).state;
  const template = {
    morning: Array.from({ length: 7 }, () => ({ start: '14:00', end: '17:00', amount: 25000 })),
    night: Array.from({ length: 7 }, (_, index) => ({
      start: '16:30',
      end: index >= 4 ? '01:30' : '00:30',
      amount: 70000,
    })),
  };
  expect(() =>
    run(state, { action: 'template', template: { ...template, night: template.night.slice(1) } }),
  ).toThrow(/siete días/);
  state = run(state, { action: 'template', template }).state;
  expect(payrollData(state).rates).toEqual(Array(7).fill(70000));
  const next = addDays(week, 7);
  state = publish(state, plan(next), 0, next).state;
  expect(publishedWeek(payrollData(state), week)!.days[0].shifts[0].amount).toBe(30000);
  expect(publishedWeek(payrollData(state), next)!.days[0].shifts.map((shift) => shift.amount)).toEqual([
    25000, 70000,
  ]);
});

test('los avisos marcan turnos sin persona, cruces y horas sin nadie en el local', () => {
  const names = new Map([[cashier.id, cashier.name]]);
  const days = plan(week, (days) => {
    days[0].shifts[0].personId = '';
    days[1].shifts[0].end = '15:00';
    days[2].shifts = [morning(cashier.id), { ...night(cashier.id), start: '16:00' }] as DraftDay['shifts'];
    days[3].shifts = [];
    days[4] = { ...days[4], closed: true, shifts: [] };
  });
  expect(planWarnings(days, names).map(({ text, blocking }) => [text, blocking])).toEqual([
    ['Falta asignar un turno el lunes 4.', true],
    ['El martes 5 el local queda sin nadie de 3 pm a 4:30 pm.', false],
    ['Caja de prueba tiene dos turnos que se cruzan el miércoles 6.', true],
    ['No hay turnos el jueves 7.', true],
  ]);
});

test('al republicar, los turnos que no cambiaron conservan el valor con el que se publicaron', () => {
  let state = publish(fixture(), plan()).state;
  const template = {
    morning: Array.from({ length: 7 }, () => ({ start: '13:00', end: '17:00', amount: 45000 })),
    night: Array.from({ length: 7 }, (_, index) => ({
      start: '16:30',
      end: index >= 4 ? '01:30' : '00:30',
      amount: index >= 4 ? 80000 : 60000,
    })),
  };
  state = run(state, { action: 'template', template }).state;

  // Sin republicar, la pantalla muestra los valores guardados de la semana publicada.
  const payroll = payrollData(state);
  const shown = draftFromWeek(week, publishedWeek(payroll, week)).map((day) =>
    shiftAmounts(
      day.date,
      day.shifts,
      shiftTemplate(payroll),
      publishedWeek(payroll, week)!.days.find((item) => item.date === day.date),
    ),
  );
  expect(shown[0]).toEqual([30000, 60000]);
  expect(shown.flat().reduce((sum, amount) => sum + amount, 0)).toBe(7 * 30000 + 4 * 60000 + 3 * 80000);

  state = publish(
    state,
    plan(week, (days) => {
      days[5].reason = 'Fiesta';
      days[1].shifts[0].end = '17:30';
      days[2].shifts[0].personId = cashier.id;
      days[2].shifts[1].personId = support.id;
      days[3].shifts.push({
        ...morning(support.id),
        start: '10:00',
        end: '13:00',
      } as DraftDay['shifts'][number]);
    }),
    1,
  ).state;
  const amounts = publishedWeek(payrollData(state), week)!.days.map((day) =>
    day.shifts.map((shift) => [shift.start, shift.amount]),
  );
  expect(amounts[0]).toEqual([
    ['13:00', 30000],
    ['16:30', 60000],
  ]);
  expect(amounts[1][0]).toEqual(['13:00', 45000]);
  expect(amounts[2]).toEqual([
    ['13:00', 30000],
    ['16:30', 60000],
  ]);
  expect(amounts[3]).toEqual([
    ['10:00', 45000],
    ['13:00', 30000],
    ['16:30', 60000],
  ]);
  expect(amounts[5]).toEqual([
    ['13:00', 30000],
    ['16:30', 80000],
  ]);
});

test('no deja publicar a una persona con turnos que se cruzan entre días ni entre semanas', () => {
  const early = (personId: string) =>
    ({ ...morning(personId), start: '00:00', end: '02:00' }) as DraftDay['shifts'][number];
  expect(() =>
    publish(
      fixture(),
      plan(week, (days) => days[1].shifts.push(early(cashier.id))),
    ),
  ).toThrow('Caja de prueba tiene turnos que se cruzan entre el lunes 4 y el martes 5.');

  const next = addDays(week, 7);
  const nextWeek = plan(next, (days) => days[0].shifts.push(early(cashier.id)));
  const first = publish(fixture(), nextWeek, 0, next).state;
  expect(() => publish(first, plan())).toThrow(
    'Caja de prueba tiene turnos que se cruzan entre el domingo 10 y el lunes 11.',
  );
  const other = publish(fixture(), plan()).state;
  expect(() => publish(other, nextWeek, 0, next)).toThrow(
    'Caja de prueba tiene turnos que se cruzan entre el domingo 10 y el lunes 11.',
  );
  const names = new Map([[cashier.id, cashier.name]]);
  expect(planWarnings(nextWeek, names, weekNeighbors(payrollData(other), next))).toContainEqual({
    date: next,
    text: 'Caja de prueba tiene turnos que se cruzan entre el domingo 10 y el lunes 11.',
    blocking: true,
  });
  expect(planWarnings(plan(), names, weekNeighbors(payrollData(first), week))).toContainEqual({
    date: addDays(week, 6),
    text: 'Caja de prueba tiene turnos que se cruzan entre el domingo 10 y el lunes 11.',
    blocking: true,
  });
});

test('el turno que siguió igual conserva su valor aunque otra persona quede con las mismas horas, en cualquier orden', () => {
  const template = {
    morning: Array.from({ length: 7 }, () => ({ start: '13:00', end: '17:00', amount: 45000 })),
    night: Array.from({ length: 7 }, (_, index) => ({
      start: '16:30',
      end: index >= 4 ? '01:30' : '00:30',
      amount: index >= 4 ? 80000 : 60000,
    })),
  };
  const a = { ...morning(support.id), start: '12:00' } as DraftDay['shifts'][number];
  const b = morning(cashier.id) as DraftDay['shifts'][number];
  for (const order of [
    (first: DraftDay['shifts'][number], second: DraftDay['shifts'][number]) => [first, second],
    (first: DraftDay['shifts'][number], second: DraftDay['shifts'][number]) => [second, first],
  ]) {
    let state = publish(
      fixture(),
      plan(week, (days) => (days[0].shifts = order(a, b))),
    ).state;
    state = run(state, { action: 'template', template }).state;
    state = publish(
      state,
      plan(week, (days) => (days[0].shifts = order({ ...a, start: '13:00' }, b))),
      1,
    ).state;
    const monday = publishedWeek(payrollData(state), week)!.days[0].shifts;
    expect(Object.fromEntries(monday.map((shift) => [shift.personId, [shift.start, shift.amount]]))).toEqual({
      [support.id]: ['13:00', 45000],
      [cashier.id]: ['13:00', 30000],
    });
  }
});
