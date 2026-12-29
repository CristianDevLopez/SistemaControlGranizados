import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { weekDates } from '../src/domain/payroll-plan.ts';
import { admin, cashier, cmd } from './support/fixture.ts';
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
