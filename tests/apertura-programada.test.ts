import { expect, test } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { openingContext, weekLines, type PayrollLine } from '../src/domain/payroll.ts';
import { needsReview, scheduledAt } from '../src/domain/payroll-week.ts';
import { weekDates, type DraftDay } from '../src/domain/payroll-plan.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, other, support } from './support/fixture.ts';

// PR 3 · apertura: el programado abre solo; si abre otra persona, un admin autoriza y la programación no cambia.
const week = '2027-01-04';
const local = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();
const second: Actor = {
  ...cashier,
  id: '10000000-0000-4000-8000-000000000007',
  name: 'Segunda caja',
  username: 'caja2',
  deviceId: '30000000-0000-4000-8000-000000000007',
  primary: false,
};
const profiles = [admin, other, cashier, second, support];
const access = { profiles, devices: [] };
const payroll = (state: State, payload: Record<string, unknown>, at: string) =>
  applyCommand(state, cmd('payroll', payload, admin, { at }), admin, at, access).state;
const request = (state: State, actor: Actor, at: string) =>
  applyCommand(state, cmd('request_shift', {}, actor, { at }), actor, at, access);
const authorize = (state: State, shiftId: string, at: string, actor: Actor = admin) =>
  applyCommand(
    state,
    cmd('authorize_shift', { shiftId, base: 0 }, actor, { at, shiftId }),
    actor,
    at,
    access,
  );

type Shift = DraftDay['shifts'][number];
const morning = (personId: string): Shift => ({ personId, kind: 'morning', start: '13:00', end: '17:00' });
const night = (personId: string): Shift => ({ personId, kind: 'night', start: '16:30', end: '00:30' });
/** Semana publicada con el lunes 4-ene: mañana de la segunda caja y noche de la caja de prueba. */
function published() {
  const empty = fixture();
  empty.shifts = [];
  return payroll(
    empty,
    {
      action: 'publish_week',
      week,
      version: 0,
      days: weekDates(week).map((date, index) => ({
        date,
        closed: index !== 0,
        reason: '',
        shifts: index === 0 ? [morning(second.id), night(cashier.id)] : [],
      })),
    },
    local('2027-01-03', '10:00'),
  );
}
const close = (state: State, shiftId: string, at: string) => {
  const shift = state.shifts.find((item) => item.id === shiftId)!;
  shift.status = 'closed';
  shift.closedAt = at;
};
const view = (lines: PayrollLine[]) =>
  lines.map((line) => [line.name, line.amount, line.shifts!.map((shift) => shift.status + ' ' + shift.text)]);

test('el programado abre sin autorización desde una hora antes de su turno', () => {
  const state = published();
  // 3:15 pm: falta más de una hora para la noche (4:30 pm), así que pide turno como hoy.
  const early = request(state, cashier, local(week, '15:15'));
  expect(early.state.shifts.at(-1)).toMatchObject({ status: 'requested' });
  expect(early.state.shifts.at(-1)!.scheduledOpening).toBeUndefined();

  // 3:30 pm: ya está dentro de la hora previa. Abre solo y presenta el conteo de apertura.
  const opened = request(state, cashier, local(week, '15:30'));
  expect(opened.result.status).toBe('accepted');
  expect(opened.result.message).toBe(
    'Turno abierto: estás programado (Noche · 4:30 pm – 12:30 am). Presenta el conteo para empezar a vender.',
  );
  const shift = opened.state.shifts.at(-1)!;
  expect(shift).toMatchObject({
    status: 'open',
    cashierId: cashier.id,
    openedAt: local(week, '15:30'),
    scheduledOpening: { date: week, plan: 'Noche · 4:30 pm – 12:30 am' },
    blindOpening: { status: 'pending' },
  });
  expect(shift.authorizedBy).toBeUndefined();
  expect(shift.unscheduledApproval).toBeUndefined();

  // A las 12:15 am del martes su turno sigue en curso: también abre solo.
  expect(request(state, cashier, local('2027-01-05', '00:15')).state.shifts.at(-1)!.status).toBe('open');
  // Después de las 12:30 am ya terminó.
  expect(request(state, cashier, local('2027-01-05', '00:40')).state.shifts.at(-1)!.status).toBe('requested');
});

test('si no está programado, sin semana publicada, sin permiso de caja o es apoyo, sigue pidiendo autorización', () => {
  const state = published();
  const at = local(week, '17:30');
  // La segunda caja terminó su mañana a las 5 pm: ahora le toca a la caja de prueba.
  expect(request(state, second, at).state.shifts.at(-1)!.status).toBe('requested');
  // Sin semana publicada todo sigue como hoy.
  const unpublished = fixture();
  unpublished.shifts = [];
  expect(request(unpublished, cashier, at).state.shifts.at(-1)!.status).toBe('requested');
  // Sin permiso de caja no pide ni abre turno, aunque esté programado (como hoy).
  expect(() => request(state, { ...cashier, permissions: { shifts: false } }, at)).toThrow(
    'No tienes permiso para esta operación.',
  );
  // Apoyo no abre caja.
  expect(() => request(state, { ...support, online: true }, at)).toThrow();
  // Sin conexión, como hoy: el cajero principal deja la solicitud para cuando haya señal.
  expect(request(state, { ...cashier, online: false }, at).state.shifts.at(-1)!.status).toBe('requested');
});

test('si abre otra persona, el admin ve a quién le toca y al autorizar la liquidación no pide nota', () => {
  let state = published();
  // 5:10 pm: la mañana de la segunda caja terminó a las 5; ahora le toca la noche a la caja de prueba.
  const at = local(week, '17:10');
  const requested = request(state, second, at);
  state = requested.state;
  const shift = state.shifts.at(-1)!;
  expect(openingContext(state, shift, profiles, at)).toBe(
    'No está programado a esta hora: le toca a Caja de prueba (Noche · 4:30 pm – 12:30 am). Si autorizas y se queda al menos la mitad del turno, la nómina le paga a Segunda el turno de Caja sin pedir nota. La programación no cambia.',
  );

  state = authorize(state, shift.id, local(week, '17:15')).state;
  const approved = state.shifts.find((item) => item.id === shift.id)!;
  expect(approved).toMatchObject({
    status: 'open',
    authorizedBy: admin.id,
    unscheduledApproval: {
      by: admin.id,
      at: local(week, '17:15'),
      planned: [
        {
          personId: cashier.id,
          date: week,
          kind: 'night',
          start: local(week, '16:30'),
          end: local('2027-01-05', '00:30'),
          amount: 60000,
        },
      ],
      extra: { kind: 'night', amount: 60000 },
    },
  });
  // La programación publicada no cambia.
  expect(state.settings[0].payroll!.weeks![0].days[0].shifts.map((item) => item.personId)).toEqual([
    second.id,
    cashier.id,
  ]);

  close(state, shift.id, local('2027-01-05', '00:32'));
  const lines = weekLines(state, profiles, week, '2027-01-10', local('2027-01-11', '10:00'));
  expect(view(lines)).toEqual([
    ['Caja de prueba', 0, ['missing Lo cubrió Segunda caja · autorizado por Administrador al abrir']],
    [
      'Segunda caja',
      60000,
      [
        'missing No se abrió la caja',
        'cover Cubrió a Caja · abrió 5:15 pm · cerró 12:32 am · autorizado por Administrador al abrir',
      ],
    ],
  ]);
  // Lo que autorizó el admin no pide nota; la mañana que no se abrió sí.
  expect(lines[0].shifts!.every((item) => item.approved)).toBe(true);
  expect(needsReview(lines[0])).toBe(false);
  expect(needsReview({ shifts: [lines[1].shifts![1]] })).toBe(false);
  expect(needsReview(lines[1])).toBe(true);
});

test('el admin autoriza sin anotar nada si la persona está programada o la semana no está publicada', () => {
  // Pidió más de una hora antes y el admin autoriza ya dentro de su turno.
  let state = request(published(), cashier, local(week, '15:00')).state;
  const shift = state.shifts.at(-1)!;
  expect(openingContext(state, shift, profiles, local(week, '16:35'))).toBe(
    'Está programado: Noche · 4:30 pm – 12:30 am.',
  );
  state = authorize(state, shift.id, local(week, '16:35')).state;
  expect(state.shifts.at(-1)!.unscheduledApproval).toBeUndefined();

  // Sin semana publicada: igual que hoy, sin contexto ni marca.
  let plain = fixture();
  plain.shifts = [];
  plain = request(plain, second, local(week, '16:40')).state;
  expect(openingContext(plain, plain.shifts.at(-1)!, profiles, local(week, '16:45'))).toBeUndefined();
  plain = authorize(plain, plain.shifts.at(-1)!.id, local(week, '16:45')).state;
  expect(plain.shifts.at(-1)!.unscheduledApproval).toBeUndefined();

  // Nadie programado a esa hora (el martes está cerrado): queda como extra autorizado, sin nota.
  let extra = request(published(), second, local('2027-01-05', '15:00')).state;
  expect(openingContext(extra, extra.shifts.at(-1)!, profiles, local('2027-01-05', '15:05'))).toBe(
    'No hay nadie programado a esta hora. Si autorizas, la nómina lo cuenta como turno extra sin pedir nota. La programación no cambia.',
  );
  extra = authorize(extra, extra.shifts.at(-1)!.id, local('2027-01-05', '15:05')).state;
  expect(extra.shifts.at(-1)!.unscheduledApproval).toMatchObject({
    by: admin.id,
    planned: [],
    extra: { kind: 'night', amount: 60000 },
  });
  close(extra, extra.shifts.at(-1)!.id, local('2027-01-05', '19:00'));
  const lines = weekLines(extra, profiles, week, '2027-01-10', local('2027-01-11', '10:00'));
  const tuesday = lines.find((line) => line.date === '2027-01-05')!;
  expect(tuesday.shifts!.map((item) => [item.status, item.text, item.approved])).toEqual([
    ['extra', 'Abrió 3:05 pm · cerró 7 pm · autorizado por Administrador al abrir', true],
  ]);
});

test('«Mi horario» del cajero sirve para saber si le toca abrir', () => {
  const state = published();
  const weeks = state.settings[0].payroll!.weeks!.map((entry) => ({
    days: entry.days.map(({ date, closed, shifts }) => ({
      date,
      closed,
      shifts: shifts.map(({ amount: _amount, ...shift }) => shift),
    })),
  }));
  expect(scheduledAt(weeks, local(week, '12:30')).map((item) => item.personId)).toEqual([second.id]);
  expect(scheduledAt(weeks, local(week, '15:45')).map((item) => item.personId)).toEqual([
    second.id,
    cashier.id,
  ]);
  expect(scheduledAt(weeks, local(week, '17:10')).map((item) => item.personId)).toEqual([cashier.id]);
  expect(scheduledAt(weeks, local(week, '11:00'))).toEqual([]);
  expect(scheduledAt(undefined, local(week, '17:10'))).toEqual([]);
  expect(ids.device).toBe(cashier.deviceId);
});
