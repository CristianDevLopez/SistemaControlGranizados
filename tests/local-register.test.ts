import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { shiftCountArticles, visibleClosingPreview } from '../src/domain/engine.ts';
import type { Actor, Command, CommandType } from '../src/domain/types.ts';
import { pinHash } from '../src/server/crypto.ts';
import { createGateway } from '../src/server/gateway.ts';
import { PgBackend } from './support/backend.ts';
import { NOW, admin, cashier, cmd, ids, support } from './support/fixture.ts';

let db: PgBackend;
let branchId: string;
let gateway: ReturnType<typeof createGateway>;
const deviceId = crypto.randomUUID();
const token = 'ab'.repeat(32);
const second: Actor = { ...support, role: 'encargado', primary: true, deviceId };
const first: Actor = { ...cashier, deviceId };

beforeAll(async () => {
  db = await PgBackend.create();
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
  gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
  await db.db.exec('delete from public.shifts');
  await db.security('staff_set', {
    userId: support.id,
    salt: 'test-cashier-2',
    hash: await pinHash('654321', 'test-cashier-2'),
  });
}, 60000);
afterAll(async () => db?.db.close());

async function call(
  path: string,
  body: unknown,
  bearer?: string,
  device: string = deviceId,
  key = token,
  branch?: string,
) {
  const response = await gateway(
    new Request('http://localhost/dexter/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: bearer
        ? {
            authorization: 'Bearer ' + bearer,
            'x-device-id': device,
            'x-device-token': key,
            ...(branch ? { 'x-branch-id': branch } : {}),
          }
        : undefined,
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const login = (username: string, pin: string, deviceToken = token) =>
  call('login-pin', { username, pin, deviceId, deviceToken });
const asAdmin = (path: string, body: unknown) =>
  call(path, body, admin.id, admin.deviceId, 'test-device-token');

function command(type: CommandType, payload: Record<string, unknown>, actor: Actor, shiftId?: string) {
  return cmd(type, payload, actor, { branchId, shiftId });
}

async function execute(bearer: string, operation: Command, administrator = false) {
  const { body, status } = administrator
    ? await asAdmin('commands', { commands: [operation] })
    : await call('commands', { commands: [operation] }, bearer);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.results[0];
}

it('vincula la tablet una vez y conserva el cierre, la apertura y los reintentos de cada cajero', async () => {
  const registration = { deviceId, token };
  expect((await asAdmin('devices/register-local', registration)).status).toBe(200);
  expect((await asAdmin('devices/register-local', registration)).status).toBe(200);
  const equipment = (await db.devices()).find((device) => device.id === deviceId);
  expect(equipment).toMatchObject({ registerAuthorizedBy: admin.id, branchId, primary: false });
  expect(equipment?.userId).toBeNull();
  expect(
    (await db.load()).state.audit.filter((entry) => entry.action === 'register_local_cash'),
  ).toHaveLength(1);

  expect((await login('apoyo', '654321')).status).toBe(403);
  // Con un token equivocado no entra a la Caja del local: entra con un equipo propio.
  const personal = await login('caja', '123456', 'wrong-token');
  expect(personal.status).toBe(200);
  expect(personal.body).toMatchObject({ deviceToken: expect.any(String) });
  expect(personal.body.deviceId).not.toBe(deviceId);
  expect(personal.body.localRegister).toBeUndefined();
  await db.db.query("update private.branch_members set role='encargado' where user_id=$1", [support.id]);
  const firstSession = (await login('caja', '123456')).body.session.access_token;
  expect((await call('snapshot', {}, cashier.id)).body.code).toBe('REGISTER_SESSION_REVOKED');
  expect((await call('snapshot', {}, firstSession, deviceId, token, crypto.randomUUID())).status).toBe(403);
  expect((await call('snapshot', {}, cashier.id, ids.device, 'test-device-token')).status).toBe(200);
  const firstOpening = command('request_shift', { base: 123456 }, first);
  const opened = await execute(firstSession, firstOpening);
  expect(opened.status, JSON.stringify(opened)).toBe('accepted');
  const shiftId = opened.referenceId;
  expect((await execute(firstSession, firstOpening)).referenceId).toBe(shiftId);
  let state = (await db.load()).state;
  const shift = state.shifts.find((record) => record.id === shiftId)!;
  expect(shift).toMatchObject({ cashierId: first.id, deviceId, status: 'open', base: 0 });
  expect((await login('apoyo', '654321')).body.code).toBe('REGISTER_BUSY');
  expect((await asAdmin('devices/register-local', { deviceId: crypto.randomUUID(), token })).body.code).toBe(
    'REGISTER_BUSY',
  );
  expect((await call('closing-preview', { shiftId, visible: true }, firstSession)).status).toBe(403);
  const openingItems = Object.fromEntries(
    shiftCountArticles(state, shift, 'opening').map(({ id }) => [id, 0]),
  );
  expect(
    (
      await execute(
        firstSession,
        command(
          'submit_blind_count',
          {
            kind: 'opening',
            shiftId,
            attempt: 1,
            cash: 0,
            items: openingItems,
          },
          first,
          shiftId,
        ),
      )
    ).code,
  ).toBe('COUNT_MATCHED');

  const order = await execute(
    firstSession,
    command(
      'create_order',
      {
        lines: [{ flavorId: ids.flavor, sizeId: state.sizes[0].id, quantity: 1 }],
        offline: true,
      },
      first,
      shiftId,
    ),
  );
  expect(order.status, JSON.stringify(order)).toBe('accepted');
  const payment = command(
    'pay',
    { orderId: order.referenceId, method: 'cash', offline: true },
    first,
    shiftId,
  );
  expect((await execute(firstSession, payment)).status).toBe('accepted');
  expect((await execute(firstSession, payment)).status).toBe('accepted');
  state = (await db.load()).state;
  expect(state.payments.filter((item) => item.orderId === order.referenceId)).toHaveLength(1);
  expect(
    (
      await db.db.query(
        "select command ? '_registerSession' as exposed from public.command_receipts where id=$1",
        [payment.id],
      )
    ).rows,
  ).toEqual([{ exposed: false }]);
  const paymentTotal = state.payments[0].amount;

  const closing = visibleClosingPreview(state, state.shifts[0]);
  const physicalItems = Object.fromEntries(
    Object.entries(closing.expectedItems).map(([key, value]) => [key, Math.max(0, value)]),
  );
  const initialClose = command(
    'submit_blind_count',
    {
      kind: 'closing',
      shiftId,
      attempt: 1,
      blind: true,
      cash: paymentTotal - 100,
      items: physicalItems,
    },
    first,
    shiftId,
  );
  expect((await execute(firstSession, initialClose)).code).toBe('COUNT_RECOUNT');
  const sync = 'sync?since=' + (await db.forBranch(branchId).revision());
  const listDevices = vi.spyOn(PgBackend.prototype, 'devices');
  try {
    const unchanged = await call(sync, undefined, firstSession, deviceId, token, branchId);
    expect(unchanged.body).toMatchObject({ unchanged: true, actor: { id: first.id, deviceId } });
    expect(listDevices.mock.calls).toEqual([[{ id: deviceId }]]);
  } finally {
    listDevices.mockRestore();
  }
  const resumed = (await login('caja', '123456')).body.session.access_token;
  expect((await call('snapshot', {}, firstSession)).body.code).toBe('REGISTER_SESSION_REVOKED');
  expect((await call(sync, undefined, firstSession, deviceId, token, branchId)).body.code).toBe(
    'REGISTER_SESSION_REVOKED',
  );
  expect((await execute(resumed, initialClose)).code).toBe('COUNT_RECOUNT');
  const recount = await execute(
    resumed,
    command(
      'submit_blind_count',
      {
        kind: 'closing',
        shiftId,
        attempt: 2,
        blind: true,
        preview: closing,
        cash: paymentTotal,
        items: physicalItems,
        notes: 'Recuento ficticio.',
      },
      first,
      shiftId,
    ),
  );
  expect(recount.status, JSON.stringify(recount)).toBe('accepted');
  const closedShift = (await db.load()).state.shifts[0];
  const submission = command(
    'submit_closing',
    {
      shiftId,
      countId: closedShift.closingCountId,
      retained: paymentTotal,
      sent: 0,
      verified: true,
      cashTotal: paymentTotal,
      transferTotal: 0,
    },
    first,
    shiftId,
  );
  expect((await execute(resumed, submission)).status).toBe('accepted');

  expect((await call('devices/register-signout', {}, resumed)).status).toBe(200);
  expect((await call('devices/register-signout', {}, resumed)).status).toBe(200);
  const secondSession = (await login('apoyo', '654321')).body.session.access_token;
  expect((await call('snapshot', {}, resumed)).body.code).toBe('REGISTER_SESSION_REVOKED');
  expect((await call('commands', { commands: [submission] }, secondSession)).status).toBe(403);
  expect((await execute(secondSession, command('request_shift', {}, second))).message).toContain(
    'confirmar el cierre anterior',
  );
  const review = await execute(
    admin.id,
    command('approve_closing', { shiftId, notes: 'Verificación ficticia.' }, admin, shiftId),
    true,
  );
  expect(review.status, JSON.stringify(review)).toBe('accepted');

  const secondOpening = command('request_shift', {}, second);
  const next = await execute(secondSession, secondOpening);
  expect(next.status, JSON.stringify(next)).toBe('accepted');
  state = (await db.load()).state;
  const newShift = state.shifts.find((record) => record.id === next.referenceId)!;
  expect(newShift).toMatchObject({
    previousRegisterShiftId: shiftId,
    cashierId: support.id,
    deviceId,
    base: paymentTotal,
    status: 'open',
  });
  expect(
    (await call('snapshot', {}, secondSession)).body.state.shifts.map((item: { id: string }) => item.id),
  ).toEqual([newShift.id]);
  const articles = Object.fromEntries(
    shiftCountArticles(state, newShift, 'opening').map(({ id }) => [id, 0]),
  );
  const nextCount = command(
    'submit_blind_count',
    { kind: 'opening', shiftId: newShift.id, cash: paymentTotal, items: articles, attempt: 1 },
    second,
    newShift.id,
  );
  expect((await execute(secondSession, nextCount)).status).toBe('accepted');
  expect((await execute(secondSession, nextCount)).status).toBe('accepted');
  state = (await db.load()).state;
  expect(
    state.counts
      .filter((count) => count.shiftId === shiftId && count.kind === 'closing' && count.by === first.id)
      .map(({ cash, by }) => ({ cash, by })),
  ).toEqual([
    { cash: paymentTotal - 100, by: first.id },
    { cash: paymentTotal, by: first.id },
  ]);
  expect(state.counts.filter((count) => count.shiftId === newShift.id)).toEqual([
    expect.objectContaining({ cash: paymentTotal, by: second.id, kind: 'opening' }),
  ]);

  await db.db.query('update private.branch_members set permissions=$1 where user_id=$2', [
    { shifts: false },
    support.id,
  ]);
  expect((await call('snapshot', {}, secondSession)).body.code).toBe('REGISTER_SESSION_REVOKED');
  await db.db.query("update private.branch_members set permissions='{}'::jsonb where user_id=$1", [
    support.id,
  ]);
  const old = await db.security('staff_get', { username: 'apoyo' });
  await db.security('staff_set', {
    userId: support.id,
    salt: 'new-salt',
    hash: await pinHash('112233', 'new-salt'),
  });
  expect((await call('snapshot', {}, secondSession)).body.code).toBe('REGISTER_SESSION_REVOKED');
  expect((await login('apoyo', '654321')).status).toBe(403);
  expect((await db.security('staff_get', { username: 'apoyo' })).pin_hash).not.toBe(old.pin_hash);
  const fresh = (await login('apoyo', '112233')).body.session.access_token;
  const revoke = await asAdmin('devices/update', { deviceId, active: false });
  expect(revoke.body.result.status, JSON.stringify(revoke.body)).toBe('accepted');
  expect((await call('snapshot', {}, fresh)).body.code).toBe('DEVICE_REVOKED');
  await db.db.query('update public.devices set active=true where id=$1', [deviceId]);
  expect((await call('snapshot', {}, fresh)).body.code).toBe('REGISTER_SESSION_REVOKED');
  const count = await db.db.query(
    'select count(*)::integer as active from private.register_sessions where device_id=$1',
    [deviceId],
  );
  expect(count.rows).toEqual([{ active: 0 }]);
});
