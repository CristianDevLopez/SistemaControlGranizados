import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { cashier, ids, support } from './support/fixture.ts';
import { PgBackend } from './support/backend.ts';
import { pinHash, sha256 } from '../src/server/crypto.ts';

let db: PgBackend;
let gateway: (request: Request) => Promise<Response>;

beforeAll(async () => {
  db = await PgBackend.create();
  gateway = createGateway({ backend: db, allowedOrigins: ['http://localhost:5173'] });
  await db.security('staff_set', {
    userId: support.id,
    salt: 'support-salt',
    hash: await pinHash('654321', 'support-salt'),
  });
}, 60000);

afterAll(async () => {
  await db?.db.close();
});

async function login(username: string, pin: string, deviceId: string, deviceToken = 'test-device-token') {
  const response = await gateway(
    new Request('http://localhost/dexter/login-pin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, pin, deviceId, deviceToken }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function authenticated(route: string, actor: typeof cashier, deviceId = ids.device) {
  const response = await gateway(
    new Request(`http://localhost/dexter/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actor.id}`,
        'x-device-id': deviceId,
        'x-device-token': 'test-device-token',
      },
      body: '{}',
    }),
  );
  return { status: response.status, body: await response.json() };
}

it('permite handoff solo del equipo principal activo y revoca la sesión operativa anterior', async () => {
  expect((await login(support.username!, '654321', ids.device, 'wrong-token')).status).toBe(403);

  await db.db.query('update private.branch_members set active=false where user_id=$1', [support.id]);
  expect((await login(support.username!, '654321', ids.device)).status).toBe(403);
  await db.db.query('update private.branch_members set active=true where user_id=$1', [support.id]);

  expect((await login(cashier.username!, '123456', ids.supportDevice)).status).toBe(403);

  const handedOff = await login(support.username!, '654321', ids.device);
  expect(handedOff.status).toBe(200);
  expect(handedOff.body.deviceId).toBe(ids.device);
  expect((await db.devices()).find((device) => device.id === ids.device)?.userId).toBe(support.id);
  expect((await db.load()).state.audit.find((entry) => entry.action === 'device_handoff')).toMatchObject({
    by: support.id,
    deviceId: ids.device,
  });

  expect((await authenticated('snapshot', cashier)).status).toBe(403);
  expect((await authenticated('snapshot', support, ids.device)).status).toBe(200);
  expect((await db.devices()).find((device) => device.id === ids.device)?.primary).toBe(true);
  expect((await db.devices()).find((device) => device.id === ids.device)?.tokenHash).toBe(
    await sha256('test-device-token'),
  );
});
