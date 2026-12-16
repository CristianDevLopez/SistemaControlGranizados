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

it('cada persona entra en cualquier equipo con un equipo propio, sin quitarle el suyo a otra', async () => {
  // Con un token equivocado no usa ese equipo: registra uno nuevo a su nombre.
  const wrong = await login(support.username!, '654321', ids.device, 'wrong-token');
  expect(wrong.status).toBe(200);
  expect(wrong.body.deviceId).not.toBe(ids.device);
  expect(wrong.body.deviceToken).toEqual(expect.any(String));

  // Sin acceso activo al local no entra.
  await db.db.query('update private.branch_members set active=false where user_id=$1', [support.id]);
  expect((await login(support.username!, '654321', ids.device)).status).toBe(403);
  await db.db.query('update private.branch_members set active=true where user_id=$1', [support.id]);

  // En el equipo de otra persona entra con un equipo propio y el equipo de la otra persona no cambia.
  const shared = await login(support.username!, '654321', ids.device);
  expect(shared.status).toBe(200);
  expect(shared.body.deviceId).not.toBe(ids.device);
  const devices = await db.devices();
  expect(devices.find((device) => device.id === ids.device)).toMatchObject({
    userId: cashier.id,
    primary: true,
  });
  expect(devices.find((device) => device.id === shared.body.deviceId)).toMatchObject({
    userId: support.id,
    active: true,
    primary: false,
  });
  expect((await db.load()).state.audit.some((entry) => entry.action === 'device_handoff')).toBe(false);
  expect((await authenticated('snapshot', cashier)).status).toBe(200);

  // Con su propio equipo vuelve a entrar sin registrar otro.
  const again = await login(support.username!, '654321', shared.body.deviceId, shared.body.deviceToken);
  expect(again.status).toBe(200);
  expect(again.body.deviceId).toBe(shared.body.deviceId);
  expect(again.body.deviceToken).toBeUndefined();
});
