import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { weekDates } from '../src/domain/payroll-plan.ts';
import { admin, cashier, cmd, support } from './support/fixture.ts';
import type { Actor, Command, State } from '../src/domain/types.ts';

// PR 3 · apertura, de punta a punta con la base de datos: el programado abre solo y el cajero lo ve.
const week = '2027-01-04';
const local = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();
let now = local('2027-01-03', '10:00');
let db: PgBackend, gateway: ReturnType<typeof createGateway>, branchId: string;
beforeAll(async () => {
  db = await PgBackend.create();
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
  gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(now) });
}, 60000);
afterAll(async () => {
  await db?.db.close();
});
const headers = (actor: Actor) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${actor.id}`,
  'x-device-id': actor.deviceId,
  'x-device-token': 'test-device-token',
  'x-branch-id': branchId,
});
async function submit(command: Command, actor: Actor) {
  const response = await gateway(
    new Request('http://localhost/dexter/commands', {
      method: 'POST',
      headers: headers(actor),
      body: JSON.stringify({ commands: [{ ...command, branchId }] }),
    }),
  );
  return (await response.json()).results[0];
}
async function snapshot(actor: Actor): Promise<{ state: State }> {
  const response = await gateway(
    new Request('http://localhost/dexter/snapshot', { method: 'GET', headers: headers(actor) }),
  );
  return response.json();
}

it('con la semana publicada, el cajero programado abre su turno sin autorización', async () => {
  // Como admin-cash.test.ts: sin el turno de prueba sembrado, para que se pueda abrir uno nuevo.
  await db.db.exec('delete from public.shifts');
  const published = await submit(
    cmd(
      'payroll',
      {
        action: 'publish_week',
        week,
        version: 0,
        days: weekDates(week).map((date, index) => ({
          date,
          closed: index !== 0,
          reason: '',
          shifts: index === 0 ? [{ personId: cashier.id, kind: 'night', start: '16:30', end: '00:30' }] : [],
        })),
      },
      admin,
      { at: now },
    ),
    admin,
  );
  expect(published.status, published.message).toBe('accepted');

  // «Mi horario» del cajero trae su turno, que es lo que usa la pantalla para avisarle que abre solo.
  const own = (await snapshot(cashier)).state.ownPayrollSchedule!;
  expect(own.weeks!.map((entry) => entry.days[0].shifts.map((shift) => shift.personId))).toEqual([
    [cashier.id],
  ]);

  now = local(week, '15:45');
  const opened = await submit(cmd('request_shift', {}, cashier, { at: now, shiftId: undefined }), cashier);
  expect(opened.status, opened.message).toBe('accepted');
  expect(opened.message).toBe(
    'Turno abierto: estás programado (Noche · 4:30 pm – 12:30 am). Presenta el conteo para empezar a vender.',
  );
  const stored = (await db.forBranch(branchId).load()).state.shifts.find(
    (shift) => shift.id === opened.referenceId,
  )!;
  expect(stored).toMatchObject({
    status: 'open',
    cashierId: cashier.id,
    scheduledOpening: { date: week, plan: 'Noche · 4:30 pm – 12:30 am' },
  });
  expect(stored.authorizedBy).toBeUndefined();
  const mine = (await snapshot(cashier)).state.shifts.find((shift) => shift.id === opened.referenceId)!;
  expect(mine).toMatchObject({ status: 'open', scheduledOpening: { date: week } });
}, 60000);

// Revisión de Cristian (29-dic): al pasar de solicitada a abierta, la base recalculaba el día con
// openedAt (private.v62_stamp_commit) y dejaba en el domingo el turno de las 6 am abierto a las 5:30.
it('abrir antes del corte para el turno de 6 am deja la caja guardada en ese día, por las tres rutas', async () => {
  const next = '2027-01-11';
  const morning6 = (personId: string) => [{ personId, kind: 'morning', start: '06:00', end: '10:00' }];
  now = local('2027-01-10', '10:00');
  const published = await submit(
    cmd(
      'payroll',
      {
        action: 'publish_week',
        week: next,
        version: 0,
        // Lunes: la caja de prueba. Martes: el apoyo (lo cubre la caja). Miércoles: la caja de prueba.
        days: weekDates(next).map((date, index) => ({
          date,
          closed: index > 2,
          reason: '',
          shifts:
            index === 0
              ? morning6(cashier.id)
              : index === 1
                ? morning6(support.id)
                : index === 2
                  ? morning6(cashier.id)
                  : [],
        })),
      },
      admin,
      { at: now },
    ),
    admin,
  );
  expect(published.status, published.message).toBe('accepted');
  const stored = async (id: string) =>
    (await db.forBranch(branchId).load()).state.shifts.find((shift) => shift.id === id)!;
  const day = async (id: string) => {
    const shift = await stored(id);
    return [shift.status, shift.businessDate, new Date(shift.operationalExpiresAt!).toISOString()];
  };
  const expires = (date: string) => new Date(`${date}T06:00:00-05:00`).toISOString();
  async function requestThenAuthorize(requestAt: string, authorizeAt: string) {
    await db.db.exec('delete from public.shifts');
    now = requestAt;
    const requested = await submit(
      cmd('request_shift', {}, cashier, { at: now, shiftId: undefined }),
      cashier,
    );
    expect(requested.status, requested.message).toBe('accepted');
    expect((await stored(requested.referenceId)).status).toBe('requested');
    now = authorizeAt;
    const shiftId = requested.referenceId;
    const authorized = await submit(
      cmd('authorize_shift', { shiftId, base: 0 }, admin, { at: now, shiftId }),
      admin,
    );
    expect(authorized.status, authorized.message).toBe('accepted');
    return shiftId;
  }

  // 1. El titular pide a las 4:55 (antes de la hora previa) y el admin autoriza a las 5:30.
  const titular = await requestThenAuthorize(local(next, '04:55'), local(next, '05:30'));
  expect(await day(titular)).toEqual(['open', next, expires('2027-01-12')]);
  expect((await stored(titular)).scheduledOpening).toMatchObject({ date: next });

  // 2. Un reemplazo (la caja cubre al apoyo del martes) pide a las 5:20 y el admin autoriza a las 5:30.
  const cover = await requestThenAuthorize(local('2027-01-12', '05:20'), local('2027-01-12', '05:30'));
  expect(await day(cover)).toEqual(['open', '2027-01-12', expires('2027-01-13')]);
  expect((await stored(cover)).unscheduledApproval?.planned).toMatchObject([
    { personId: support.id, date: '2027-01-12' },
  ]);

  // 3. El titular abre directo a las 5:30 (como ya quedaba bien).
  await db.db.exec('delete from public.shifts');
  now = local('2027-01-13', '05:30');
  const direct = await submit(cmd('request_shift', {}, cashier, { at: now, shiftId: undefined }), cashier);
  expect(direct.status, direct.message).toBe('accepted');
  expect(await day(direct.referenceId)).toEqual(['open', '2027-01-13', expires('2027-01-14')]);

  // La base no acepta un día programado que la programación publicada no respalda.
  const cfg = (await db.forBranch(branchId).load()).state.settings[0];
  const check = async (day: string, item: Record<string, unknown>) =>
    (
      await db.db.query<{ day: string }>('select private.v73_scheduled_day($1::jsonb,$2::jsonb,$3) as day', [
        JSON.stringify(cfg),
        JSON.stringify(item),
        day,
      ])
    ).rows[0].day;
  const wednesday = (time: string, personId = cashier.id) => ({
    cashierId: personId,
    openedAt: local('2027-01-13', time),
    scheduledOpening: { date: '2027-01-13', plan: '' },
  });
  // Con el turno publicado del miércoles a las 6 am, abriendo a las 5:30: sí.
  expect(await check('2027-01-12', wednesday('05:30'))).toBe('2027-01-13');
  // Más de una hora antes del turno: queda en el día operativo.
  expect(await check('2027-01-12', wednesday('04:30'))).toBe('2027-01-12');
  // Otra persona que no está programada ese día: tampoco.
  expect(await check('2027-01-12', wednesday('05:30', support.id))).toBe('2027-01-12');
  // Jueves cerrado: tampoco.
  expect(
    await check('2027-01-13', {
      cashierId: cashier.id,
      openedAt: local('2027-01-14', '05:30'),
      scheduledOpening: { date: '2027-01-14', plan: '' },
    }),
  ).toBe('2027-01-13');
}, 60000);

// Tercera revisión (29-dic): al autorizar, el servidor anota el turno que nombró el aviso. Para eso el
// gateway le pasa las personas al motor (quién abre caja).
it('al autorizar a un reemplazo, la caja guardada dice qué turno cubre', async () => {
  const titular = crypto.randomUUID();
  await db.db.query('insert into auth.users(id,email) values($1,$2)', [titular, `${titular}@test.invalid`]);
  await db.forBranch(branchId).saveProfile({
    id: titular,
    name: 'Segunda caja',
    username: 'caja2',
    role: 'encargado',
    active: true,
    permissions: { shifts: true },
  });
  const later = '2027-01-18';
  now = local('2027-01-17', '10:00');
  const published = await submit(
    cmd(
      'payroll',
      {
        action: 'publish_week',
        week: later,
        version: 0,
        days: weekDates(later).map((date, index) => ({
          date,
          closed: index !== 0,
          reason: '',
          shifts: index === 0 ? [{ personId: titular, kind: 'morning', start: '13:00', end: '17:00' }] : [],
        })),
      },
      admin,
      { at: now },
    ),
    admin,
  );
  expect(published.status, published.message).toBe('accepted');
  await db.db.exec('delete from public.shifts');
  now = local(later, '13:00');
  const requested = await submit(cmd('request_shift', {}, cashier, { at: now, shiftId: undefined }), cashier);
  expect(requested.status, requested.message).toBe('accepted');
  now = local(later, '13:05');
  const shiftId = requested.referenceId;
  const authorized = await submit(
    cmd('authorize_shift', { shiftId, base: 0 }, admin, { at: now, shiftId }),
    admin,
  );
  expect(authorized.status, authorized.message).toBe('accepted');
  const stored = (await db.forBranch(branchId).load()).state.shifts.find((shift) => shift.id === shiftId)!;
  expect(stored.unscheduledApproval).toMatchObject({
    by: admin.id,
    covers: { personId: titular, date: later, kind: 'morning', amount: 30000 },
  });
}, 60000);
