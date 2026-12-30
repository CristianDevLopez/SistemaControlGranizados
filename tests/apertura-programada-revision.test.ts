import { expect, test } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { openingContext, weekLines, type PayrollLine } from '../src/domain/payroll.ts';
import { needsReview } from '../src/domain/payroll-week.ts';
import { shiftExpired } from '../src/domain/operating-day.ts';
import { weekDates, type DraftDay } from '../src/domain/payroll-plan.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, other, support } from './support/fixture.ts';

// PR 3 · casos de la revisión de Cristian (29-dic): franja contada dos veces, autorización ligada a lo
// programado, apertura antes del corte y aviso de cobertura parcial.
const week = '2027-01-04';
const local = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();
const person = (n: number, name: string, username: string): Actor => ({
  ...cashier,
  id: `10000000-0000-4000-8000-00000000000${n}`,
  name,
  username,
  deviceId: `30000000-0000-4000-8000-00000000000${n}`,
  primary: false,
});
const second = person(7, 'Segunda caja', 'caja2');
const third = person(8, 'Tercera caja', 'caja3');
const profiles = [admin, other, cashier, second, third, support];
const access = { profiles, devices: [] };
const payroll = (state: State, payload: Record<string, unknown>, at: string) => {
  const applied = applyCommand(state, cmd('payroll', payload, admin, { at }), admin, at, access);
  expect(applied.result.status, applied.result.message).toBe('accepted');
  return applied.state;
};
const request = (state: State, actor: Actor, at: string) =>
  applyCommand(state, cmd('request_shift', {}, actor, { at }), actor, at, access);
const authorize = (state: State, shiftId: string, at: string) =>
  applyCommand(state, cmd('authorize_shift', { shiftId, base: 0 }, admin, { at, shiftId }), admin, at, access)
    .state;
const close = (state: State, shiftId: string, at: string) => {
  const shift = state.shifts.find((item) => item.id === shiftId)!;
  shift.status = 'closed';
  shift.closedAt = at;
};
type Shift = DraftDay['shifts'][number];
const night = (personId: string): Shift => ({ personId, kind: 'night', start: '16:30', end: '00:30' });
/** Publica (o republica) la semana con solo el lunes abierto. */
const publish = (state: State, monday: Shift[], version = 0) =>
  payroll(
    state,
    {
      action: 'publish_week',
      week,
      version,
      days: weekDates(week).map((date, index) => ({
        date,
        closed: index !== 0,
        reason: '',
        shifts: index === 0 ? monday : [],
      })),
    },
    local('2027-01-03', '10:00'),
  );
const empty = () => {
  const state = fixture();
  state.shifts = [];
  return state;
};
const lines = (state: State, from = week, to = '2027-01-10') =>
  weekLines(state, profiles, from, to, local('2027-01-11', '10:00'));
const view = (rows: PayrollLine[]) =>
  rows.map((line) => [
    line.name,
    line.date,
    line.amount,
    line.shifts!.map((shift) => shift.status + ' ' + shift.text + (shift.approved ? ' ✓' : '')),
  ]);
/** Pide turno, el admin lo autoriza y lo cierra: devuelve el estado y el texto que vio el admin. */
function relief(state: State, actor: Actor, opened: string, closed: string) {
  state = request(state, actor, opened).state;
  const shift = state.shifts.at(-1)!;
  const context = openingContext(state, shift, profiles, opened);
  state = authorize(state, shift.id, opened);
  close(state, shift.id, closed);
  return { state, context, shift: state.shifts.find((item) => item.id === shift.id)! };
}

test('1 · dos programados a la misma hora y un solo reemplazo: se paga un turno, el otro pide nota', () => {
  const { state, context } = relief(
    publish(empty(), [night(cashier.id), night(second.id)]),
    third,
    local(week, '17:00'),
    local('2027-01-05', '00:30'),
  );
  expect(context).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Noche · 4:30 pm – 12:30 am) y Segunda caja (Noche · 4:30 pm – 12:30 am). Si autorizas y se queda al menos la mitad del turno, la nómina le paga a Tercera el turno de Caja sin pedir nota. El turno de Segunda sí pide nota. La programación no cambia.',
  );
  const rows = lines(state);
  expect(view(rows)).toEqual([
    ['Caja de prueba', week, 0, ['missing Lo cubrió Tercera caja · autorizado por Administrador al abrir ✓']],
    ['Segunda caja', week, 0, ['missing La caja la tenía Tercera, que ya cuenta para otro turno a esa hora']],
    [
      'Tercera caja',
      week,
      60000,
      ['cover Cubrió a Caja · abrió 5 pm · cerró 12:30 am · autorizado por Administrador al abrir ✓'],
    ],
  ]);
  // Una sola apertura de $60.000: lo de Segunda queda para revisar con nota.
  expect(rows.reduce((sum, line) => sum + line.amount, 0)).toBe(60000);
  expect(rows.map((line) => needsReview(line))).toEqual([false, true, false]);
});

test('1 · tampoco se paga como cobertura el turno de alguien que trabajó a la misma hora sin la caja', () => {
  // La caja de prueba abrió su noche; la segunda caja también estaba programada, pero no tuvo la caja.
  let state = publish(empty(), [night(cashier.id), night(second.id)]);
  state = request(state, cashier, local(week, '16:30')).state;
  close(state, state.shifts.at(-1)!.id, local('2027-01-05', '00:30'));
  const rows = lines(state);
  expect(view(rows)).toEqual([
    ['Caja de prueba', week, 60000, ['ok Abrió 4:30 pm · cerró 12:30 am']],
    ['Segunda caja', week, 0, ['missing La caja la tenía Caja, que ya cuenta para otro turno a esa hora']],
  ]);
  expect(needsReview(rows[1])).toBe(true);
});

test('2 · si después cambian al titular del turno autorizado, la liquidación pide revisión', () => {
  let { state } = relief(
    publish(empty(), [night(cashier.id)]),
    second,
    local(week, '17:00'),
    local('2027-01-05', '00:30'),
  );
  expect(lines(state).every((line) => !needsReview(line))).toBe(true);

  // Republican la semana con la tercera caja en lugar de la caja de prueba.
  state = publish(state, [night(third.id)], 1);
  const rows = lines(state);
  expect(view(rows)).toEqual([
    ['Segunda caja', week, 60000, ['cover Cubrió a Tercera · abrió 5 pm · cerró 12:30 am']],
    ['Tercera caja', week, 0, ['missing Lo cubrió Segunda caja']],
  ]);
  expect(rows.map((line) => needsReview(line))).toEqual([true, true]);
});

test('2 · si cambian el tipo o el valor del turno autorizado, la liquidación pide revisión', () => {
  // Programado como mañana con las horas de la noche ($30.000); después lo pasan a noche ($60.000).
  let { state } = relief(
    publish(empty(), [{ personId: cashier.id, kind: 'morning', start: '16:30', end: '00:30' }]),
    second,
    local(week, '17:00'),
    local('2027-01-05', '00:30'),
  );
  expect(view(lines(state))[1][3]).toEqual([
    'cover Cubrió a Caja · abrió 5 pm · cerró 12:30 am · autorizado por Administrador al abrir ✓',
  ]);
  expect(lines(state)[1].amount).toBe(30000);

  state = publish(state, [night(cashier.id)], 1);
  const rows = lines(state);
  expect(view(rows)).toEqual([
    ['Caja de prueba', week, 0, ['missing Lo cubrió Segunda caja']],
    ['Segunda caja', week, 60000, ['cover Cubrió a Caja · abrió 5 pm · cerró 12:30 am']],
  ]);
  expect(rows.map((line) => needsReview(line))).toEqual([true, true]);
});

test('2 · un extra autorizado pide revisión si después programan a alguien o cambia su valor', () => {
  // Martes cerrado: nadie programado. La segunda caja abre con autorización como extra.
  const base = publish(empty(), [night(cashier.id)]);
  const extra = relief(base, second, local('2027-01-05', '17:00'), local('2027-01-05', '23:00'));
  const tuesday = (state: State) => lines(state).find((line) => line.date === '2027-01-05')!;
  expect(tuesday(extra.state).shifts![0]).toMatchObject({ status: 'extra', amount: 60000, approved: true });

  // Cambia el valor de la noche en las tarifas: el extra ya no es el que se autorizó.
  const night70 = Array.from({ length: 7 }, () => ({ start: '16:30', end: '00:30', amount: 70000 }));
  const morning = Array.from({ length: 7 }, () => ({ start: '13:00', end: '17:00', amount: 30000 }));
  const repriced = payroll(
    structuredClone(extra.state),
    { action: 'template', template: { morning, night: night70 } },
    local('2027-01-06', '10:00'),
  );
  expect(tuesday(repriced).shifts![0]).toMatchObject({ status: 'extra', amount: 70000 });
  expect(needsReview(tuesday(repriced))).toBe(true);
});

test('3 · abrir antes del corte para el turno de 6 am deja el turno en ese día y no vence a las 6', () => {
  const morning6: Shift = { personId: cashier.id, kind: 'morning', start: '06:00', end: '10:00' };
  // El programado abre a las 5:30 am del lunes (el corte es a las 6 am).
  let state = request(publish(empty(), [morning6]), cashier, local(week, '05:30')).state;
  const shift = state.shifts.at(-1)!;
  expect(shift).toMatchObject({
    status: 'open',
    businessDate: week,
    operationalExpiresAt: '2027-01-05T06:00:00-05:00',
  });
  expect(shiftExpired(state, shift, local(week, '06:05'))).toBe(false);
  close(state, shift.id, local(week, '10:05'));
  expect(view(lines(state))).toEqual([
    ['Caja de prueba', week, 30000, ['ok Abrió 5:30 am · cerró 10:05 am']],
  ]);
  // El domingo no queda ningún turno extra.
  expect(lines(state, '2026-12-28', '2027-01-03')).toEqual([]);

  // Lo mismo si a esa hora el admin autoriza a otra persona para ese turno.
  const covered = relief(publish(empty(), [morning6]), second, local(week, '05:30'), local(week, '10:00'));
  expect(covered.shift.businessDate).toBe(week);
  expect(view(lines(covered.state))).toEqual([
    ['Caja de prueba', week, 0, ['missing Lo cubrió Segunda caja · autorizado por Administrador al abrir ✓']],
    [
      'Segunda caja',
      week,
      30000,
      ['cover Cubrió a Caja · abrió 5:30 am · cerró 10 am · autorizado por Administrador al abrir ✓'],
    ],
  ]);
  expect(lines(covered.state, '2026-12-28', '2027-01-03')).toEqual([]);
});

test('4 · si queda menos de la mitad del turno o es un relevo, el aviso dice que la nómina pedirá nota', () => {
  // La caja de prueba no abrió; la segunda caja abre a las 10 pm.
  const late = relief(
    publish(empty(), [night(cashier.id)]),
    second,
    local(week, '22:00'),
    local('2027-01-05', '00:30'),
  );
  expect(late.context).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Noche · 4:30 pm – 12:30 am). Queda menos de la mitad del turno, así que la nómina pedirá una nota para pagarlo. La programación no cambia.',
  );
  let rows = lines(late.state);
  expect(view(rows)).toEqual([
    ['Caja de prueba', week, 0, ['missing Otra persona abrió solo parte del turno']],
    ['Segunda caja', week, 60000, ['extra Abrió 10 pm · cerró 12:30 am']],
  ]);
  expect(rows.map((line) => needsReview(line))).toEqual([true, true]);

  // Relevo: la caja de prueba abrió su turno y a las 10 pm le entrega a la segunda caja.
  let state = request(publish(empty(), [night(cashier.id)]), cashier, local(week, '16:30')).state;
  close(state, state.shifts.at(-1)!.id, local(week, '22:00'));
  const handoff = relief(state, second, local(week, '22:00'), local('2027-01-05', '00:30'));
  expect(handoff.context).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Noche · 4:30 pm – 12:30 am). Es un relevo, así que la nómina pedirá una nota para pagarlo. La programación no cambia.',
  );
  rows = lines(handoff.state);
  expect(view(rows)).toEqual([
    ['Caja de prueba', week, 60000, ['ok Abrió 4:30 pm · cerró 10 pm']],
    ['Segunda caja', week, 60000, ['extra Abrió 10 pm · cerró 12:30 am']],
  ]);
  expect(rows.map((line) => needsReview(line))).toEqual([false, true]);
});

test('4 · sin semana publicada, la solicitud avisa que la debe autorizar un admin', () => {
  const requested = request(empty(), cashier, local(week, '17:00'));
  expect(requested.state.shifts.at(-1)!.status).toBe('requested');
  expect(requested.result.message).toBe('Solicitud enviada. Un administrador debe autorizar el turno.');
});

// Segunda revisión de Cristian (29-dic, sobre 0628db9).

test('1b · si después agregan al reemplazo en el mismo horario, su caja no paga también el turno cubierto', () => {
  let { state } = relief(
    publish(empty(), [night(cashier.id)]),
    second,
    local(week, '17:00'),
    local('2027-01-05', '00:30'),
  );
  // Republican dejando a la caja de prueba y agregando a la segunda caja en el mismo horario.
  state = publish(state, [night(cashier.id), night(second.id)], 1);
  const rows = lines(state);
  expect(view(rows)).toEqual([
    [
      'Caja de prueba',
      week,
      0,
      ['missing La caja la tenía Segunda, que ya cuenta para otro turno a esa hora'],
    ],
    ['Segunda caja', week, 60000, ['ok Abrió 5 pm · cerró 12:30 am']],
  ]);
  expect(rows.reduce((sum, line) => sum + line.amount, 0)).toBe(60000);
  expect(rows.map((line) => needsReview(line))).toEqual([true, false]);
});

test('1b · con dos programados desde el principio, si abre el segundo de la lista se paga un solo turno', () => {
  let state = publish(empty(), [night(cashier.id), night(second.id)]);
  state = request(state, second, local(week, '16:30')).state;
  expect(state.shifts.at(-1)!.status).toBe('open');
  close(state, state.shifts.at(-1)!.id, local('2027-01-05', '00:30'));
  const rows = lines(state);
  expect(view(rows)).toEqual([
    [
      'Caja de prueba',
      week,
      0,
      ['missing La caja la tenía Segunda, que ya cuenta para otro turno a esa hora'],
    ],
    ['Segunda caja', week, 60000, ['ok Abrió 4:30 pm · cerró 12:30 am']],
  ]);
  expect(rows.reduce((sum, line) => sum + line.amount, 0)).toBe(60000);
});

test('2b · si el reemplazo pasa a titular con otro tipo o valor, la liquidación pide revisión', () => {
  const morning: Shift = { personId: cashier.id, kind: 'morning', start: '13:00', end: '17:00' };
  const { state } = relief(publish(empty(), [morning]), second, local(week, '13:00'), local(week, '17:00'));

  // Lo republican solo con la segunda caja, como noche a las mismas horas ($60.000 en vez de $30.000).
  const changed = publish(structuredClone(state), [{ ...morning, personId: second.id, kind: 'night' }], 1);
  let rows = lines(changed);
  expect(view(rows)).toEqual([
    [
      'Segunda caja',
      week,
      60000,
      ['ok Abrió 1 pm · cerró 5 pm · la programación cambió después de autorizar la apertura'],
    ],
  ]);
  expect(needsReview(rows[0])).toBe(true);

  // Si solo cambia el titular (mismo turno y valor que se autorizó), no pide nota.
  const same = publish(structuredClone(state), [{ ...morning, personId: second.id }], 1);
  rows = lines(same);
  expect(view(rows)).toEqual([['Segunda caja', week, 30000, ['ok Abrió 1 pm · cerró 5 pm']]]);
  expect(needsReview(rows[0])).toBe(false);
});

test('3b · el turno de 6 am autorizado a las 5:30, o abierto desde la Caja del local, queda en el lunes', () => {
  const morning6: Shift = { personId: cashier.id, kind: 'morning', start: '06:00', end: '10:00' };
  // El titular pide a las 4:55 (antes de la hora previa) y el admin autoriza a las 5:30.
  let state = request(publish(empty(), [morning6]), cashier, local(week, '04:55')).state;
  const requested = state.shifts.at(-1)!;
  expect(requested.status).toBe('requested');
  state = authorize(state, requested.id, local(week, '05:30'));
  const authorized = state.shifts.find((item) => item.id === requested.id)!;
  expect(authorized).toMatchObject({
    status: 'open',
    authorizedBy: admin.id,
    businessDate: week,
    operationalExpiresAt: '2027-01-05T06:00:00-05:00',
    scheduledOpening: { date: week, plan: 'Mañana · 6 – 10 am' },
  });
  expect(authorized.unscheduledApproval).toBeUndefined();
  close(state, authorized.id, local(week, '10:00'));
  expect(view(lines(state))).toEqual([['Caja de prueba', week, 30000, ['ok Abrió 5:30 am · cerró 10 am']]]);
  expect(lines(state, '2026-12-28', '2027-01-03')).toEqual([]);

  // Desde la Caja del local (registrada antes del 15-dic) abre directo a las 5:30.
  const register = { ...cashier, registerAuthorizedBy: admin.id, online: true };
  const opened = request(publish(empty(), [morning6]), register, local(week, '05:30'));
  expect(opened.state.shifts.at(-1)).toMatchObject({
    status: 'open',
    businessDate: week,
    operationalExpiresAt: '2027-01-05T06:00:00-05:00',
  });
  expect(opened.result.message).toBe('Turno abierto. Presenta el conteo a ciegas para empezar a cobrar.');
});

// Tercera revisión de Cristian (29-dic, sobre 0cfe0db): la exención va ligada al turno que nombró el
// aviso, y cuando el reemplazo pasa a titular se mira cuánto cubrió de verdad.

test('3r-1 · la exención es solo para el turno que nombró el aviso, aunque después republiquen', () => {
  const morningA: Shift = { personId: cashier.id, kind: 'morning', start: '13:00', end: '17:00' };
  const nightC: Shift = { personId: third.id, kind: 'night', start: '13:30', end: '17:30' };
  const authorized = relief(
    publish(empty(), [morningA, nightC]),
    second,
    local(week, '13:30'),
    local(week, '17:30'),
  );
  expect(authorized.context).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Mañana · 1 – 5 pm) y Tercera caja (Noche · 1:30 – 5:30 pm). Si autorizas y se queda al menos la mitad del turno, la nómina le paga a Segunda el turno de Caja sin pedir nota. El turno de Tercera sí pide nota. La programación no cambia.',
  );
  expect(authorized.shift.unscheduledApproval?.covers).toMatchObject({
    personId: cashier.id,
    kind: 'morning',
    amount: 30000,
  });
  expect(view(lines(authorized.state))).toEqual([
    ['Caja de prueba', week, 0, ['missing Lo cubrió Segunda caja · autorizado por Administrador al abrir ✓']],
    [
      'Segunda caja',
      week,
      30000,
      ['cover Cubrió a Caja · abrió 1:30 pm · cerró 5:30 pm · autorizado por Administrador al abrir ✓'],
    ],
    ['Tercera caja', week, 0, ['missing La caja la tenía Segunda, que ya cuenta para otro turno a esa hora']],
  ]);

  // Dejan solo a C y republican: la caja de B cubre a C, pero el aviso no prometió ese turno.
  let rows = lines(publish(structuredClone(authorized.state), [nightC], 1));
  expect(view(rows)).toEqual([
    ['Segunda caja', week, 60000, ['cover Cubrió a Tercera · abrió 1:30 pm · cerró 5:30 pm']],
    ['Tercera caja', week, 0, ['missing Lo cubrió Segunda caja']],
  ]);
  expect(rows.map((line) => needsReview(line))).toEqual([true, true]);

  // Dejan a B como titular del turno de C: tampoco es el turno que nombró el aviso.
  rows = lines(publish(structuredClone(authorized.state), [{ ...nightC, personId: second.id }], 1));
  expect(view(rows)).toEqual([
    [
      'Segunda caja',
      week,
      60000,
      ['ok Abrió 1:30 pm · cerró 5:30 pm · la programación cambió después de autorizar la apertura'],
    ],
  ]);
  expect(needsReview(rows[0])).toBe(true);

  // Como titular del turno que sí nombró el aviso (el de A), cubriendo más de la mitad: sin nota.
  rows = lines(publish(structuredClone(authorized.state), [{ ...morningA, personId: second.id }], 1));
  expect(view(rows)).toEqual([['Segunda caja', week, 30000, ['ok Abrió 1:30 pm · cerró 5:30 pm']]]);
  expect(needsReview(rows[0])).toBe(false);
});

test('3r-2 · una cobertura parcial no queda sin nota aunque republiquen el turno a nombre del reemplazo', () => {
  const morningA: Shift = { personId: cashier.id, kind: 'morning', start: '13:00', end: '17:00' };
  const partial = relief(publish(empty(), [morningA]), second, local(week, '16:30'), local(week, '17:00'));
  expect(partial.context).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Mañana · 1 – 5 pm). Queda menos de la mitad del turno, así que la nómina pedirá una nota para pagarlo. La programación no cambia.',
  );
  expect(partial.shift.unscheduledApproval?.covers).toBeUndefined();

  // Republican el turno de A a nombre de B: media hora no paga $30.000 sin nota.
  const rows = lines(publish(structuredClone(partial.state), [{ ...morningA, personId: second.id }], 1));
  expect(view(rows)).toEqual([
    [
      'Segunda caja',
      week,
      30000,
      ['ok Abrió 4:30 pm · cerró 5 pm · la programación cambió después de autorizar la apertura'],
    ],
  ]);
  expect(needsReview(rows[0])).toBe(true);
});
