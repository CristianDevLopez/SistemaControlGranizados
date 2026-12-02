import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, cmd } from './support/fixture.ts';
import { PgBackend } from './support/backend.ts';

let db: PgBackend;
let gateway: (request: Request) => Promise<Response>;

beforeAll(async () => {
  db = await PgBackend.create();
  gateway = createGateway({ backend: db, allowedOrigins: ['http://localhost:5173'] });
}, 60000);

afterAll(async () => {
  await db?.db.close();
});

async function request(route: string, payload: unknown, actor = cashier) {
  const response = await gateway(
    new Request(`http://localhost/dexter/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actor.id}`,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
      },
      body: JSON.stringify(payload),
    }),
  );
  return { status: response.status, body: await response.json() };
}

it('fuerza el cambio del PIN asignado y bloquea operaciones hasta completarlo', async () => {
  const reset = await request('users/update', { userId: cashier.id, pin: '654321' }, admin);
  expect(reset.status).toBe(200);

  const before = await request('snapshot', {});
  expect(before.status).toBe(200);
  expect(before.body.actor.requiresPinChange).toBe(true);

  const blocked = await request('commands', { commands: [cmd('request_shift', {})] });
  expect(blocked.status).toBe(403);
  expect(blocked.body.code).toBe('PIN_CHANGE_REQUIRED');

  const unchanged = await request('users/change-pin', { pin: '654321' });
  expect(unchanged.status).toBe(400);
  const changed = await request('users/change-pin', { pin: '987654' });
  expect(changed.status).toBe(200);

  const after = await request('snapshot', {});
  expect(after.status).toBe(200);
  expect(after.body.actor.requiresPinChange).toBeUndefined();
});
