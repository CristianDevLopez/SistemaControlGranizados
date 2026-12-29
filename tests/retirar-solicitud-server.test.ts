import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { createGateway } from '../src/server/gateway.ts';
import type { Actor, Command, CommandType } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, other } from './support/fixture.ts';

// AC-10 por la API y el commit real de PostgreSQL: el cajero retira su solicitud, nadie más puede, y
// PostgreSQL rechaza un retiro alterado aunque llegue con un estado fabricado.

let db: PgBackend, api: ReturnType<typeof createGateway>, branchId: string;
let clock = Date.parse(NOW);
const tick = () => new Date((clock += 60_000)).toISOString();
beforeAll(async () => {
  db = await PgBackend.create();
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
  api = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(clock) });
}, 60000);
afterAll(async () => await db?.db.close());

/** Aplica y guarda un comando como lo haría el servidor (para preparar el caso). */
async function commit(type: CommandType, payload: Record<string, unknown>, actor: Actor = cashier) {
  const loaded = await db.load();
  const at = tick();
  const command = cmd(type, payload, actor, {
    branchId,
    at,
    configVersion: loaded.state.settings[0].version,
  });
  const applied = applyCommand(loaded.state, command, actor, at);
  expect(applied.result.status, applied.result.message).toBe('accepted');
  await db.commit(loaded.revision, command, applied.state, applied.result);
  return applied.result.referenceId!;
}

/** Envía el comando por la API, como la app. */
async function send(type: CommandType, payload: Record<string, unknown>, actor: Actor) {
  const loaded = await db.load();
  const command: Command = {
    ...cmd(type, payload, actor, { at: tick(), configVersion: loaded.state.settings[0].version }),
    branchId,
  };
  const response = await api(
    new Request('http://localhost/dexter/commands', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + actor.id,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
        'x-branch-id': branchId,
      },
      body: JSON.stringify({ commands: [command] }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()).results[0];
}

async function sale() {
  const sizeId = (await db.load()).state.sizes[0].id;
  const orderId = await commit('create_order', { lines: [{ flavorId: ids.flavor, sizeId, quantity: 1 }] });
  await commit('pay', { orderId, deliver: true });
  return orderId;
}

const kinds = {
  'anulación de venta': async () =>
    commit('request_void', {
      orderId: await sale(),
      voidReason: 'Se registró dos veces',
      evidenceId: ids.photo,
    }),
  'daño reportado': async () =>
    commit('report_damage', {
      loss: {
        kind: 'cups',
        sizeId: (await db.load()).state.sizes[0].id,
        quantity: 1,
        reasonType: 'Derrame',
        from: new Date(clock - 600_000).toISOString(),
        until: new Date(clock).toISOString(),
        notes: 'Se cayó',
        evidenceId: ids.photo,
      },
    }),
  'cambio de medio de pago': async () =>
    commit('request_payment_change', { orderId: await sale(), notes: 'Fue por Nequi' }),
};

describe('retirar por la API', () => {
  for (const [name, ask] of Object.entries(kinds))
    it(`${name}: otro no puede, el cajero sí y queda «Retirada» una sola vez`, async () => {
      const requestId = await ask();
      const before = (await db.load()).state;
      const refused = await send('withdraw_request', { requestId }, other);
      expect(refused).toMatchObject({
        message: 'Solo quien hizo la solicitud puede retirarla.',
        code: 'FORBIDDEN',
      });
      const done = await send('withdraw_request', { requestId }, cashier);
      expect(done.status, JSON.stringify(done)).toBe('accepted');
      const after = (await db.load()).state;
      const request = after.requests.find((item) => item.id === requestId)!;
      expect(request).toMatchObject({ status: 'rejected', reviewedBy: cashier.id });
      expect(request.withdrawnAt).toBeTruthy();
      expect(after.stock).toEqual(before.stock);
      expect(after.payments).toEqual(before.payments);
      const again = await send('withdraw_request', { requestId }, cashier);
      expect(again.status).not.toBe('accepted');
    });
});

describe('retirar sin conexión', () => {
  it('la API lo rechaza con y sin la migración, y con conexión funciona aunque la migración no esté', async () => {
    const before = await PgBackend.create({ beforeMigration: '20261229120000' });
    const beforeApi = createGateway({ backend: before, allowedOrigins: [], now: () => new Date(clock) });
    try {
      const beforeBranch = (await before.platform(admin.id, 'access')).legacyBranchId;
      for (const [backend, gateway, branch] of [
        [db, api, branchId],
        [before, beforeApi, beforeBranch],
      ] as const) {
        const loaded = await backend.load();
        const sizeId = loaded.state.sizes[0].id;
        const prepare = async (type: CommandType, payload: Record<string, unknown>) => {
          const current = await backend.load();
          const command = cmd(type, payload, cashier, {
            branchId: branch,
            at: tick(),
            configVersion: current.state.settings[0].version,
          });
          const applied = applyCommand(current.state, command, cashier, command.at);
          expect(applied.result.status, applied.result.message).toBe('accepted');
          await backend.commit(current.revision, command, applied.state, applied.result);
          return applied.result.referenceId!;
        };
        const orderId = await prepare('create_order', {
          lines: [{ flavorId: ids.flavor, sizeId, quantity: 1 }],
        });
        await prepare('pay', { orderId, deliver: true });
        const requestId = await prepare('request_void', {
          orderId,
          voidReason: 'Se registró dos veces',
          evidenceId: ids.photo,
        });
        const post = async (payload: Record<string, unknown>) => {
          const current = await backend.load();
          const response = await gateway(
            new Request('http://localhost/dexter/commands', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + cashier.id,
                'x-device-id': cashier.deviceId,
                'x-device-token': 'test-device-token',
                'x-branch-id': branch,
              },
              body: JSON.stringify({
                commands: [
                  {
                    ...cmd('withdraw_request', payload, cashier, {
                      at: tick(),
                      configVersion: current.state.settings[0].version,
                    }),
                    branchId: branch,
                  },
                ],
              }),
            }),
          );
          return (await response.json()).results[0];
        };
        const refused = await post({ requestId, offline: true });
        expect(refused).toMatchObject({
          message: 'Retirar una solicitud requiere conexión.',
          code: 'ONLINE_REQUIRED',
        });
        expect((await backend.load()).state.requests.find((item) => item.id === requestId)?.status).toBe(
          'pending',
        );
        const done = await post({ requestId });
        expect(done.status, JSON.stringify(done)).toBe('accepted');
      }
    } finally {
      await before.db.close();
    }
  }, 120000);
});

describe('PostgreSQL protege el retiro', () => {
  it('rechaza otra persona, sin conexión, un estado distinto o la solicitud alterada; acepta el válido una vez', async () => {
    const requestId = await kinds['daño reportado']();
    const loaded = await db.load();
    const build = (actor: Actor, extra: Record<string, unknown> = {}) => {
      const at = tick();
      const command = cmd('withdraw_request', { requestId, ...extra }, cashier, {
        branchId,
        at,
        configVersion: loaded.state.settings[0].version,
      });
      const applied = applyCommand(loaded.state, command, cashier, at);
      expect(applied.result.status, applied.result.message).toBe('accepted');
      return { command: { ...command, actorId: actor.id }, applied };
    };
    const forge = (change: (request: Record<string, unknown>) => void) => {
      const { command, applied } = build(cashier);
      const state = structuredClone(applied.state);
      change(state.requests.find((item) => item.id === requestId) as never);
      return db.commit(loaded.revision, command, state, applied.result);
    };
    // Otra persona: el mismo resultado firmado por otro.
    const foreign = build(other);
    await expect(
      db.commit(loaded.revision, foreign.command, foreign.applied.state, foreign.applied.result),
    ).rejects.toThrow(/Solo quien hizo la solicitud/);
    // Sin conexión (el servidor ya lo rechaza; aquí se fabrica el comando para probar PostgreSQL).
    const offline = build(cashier);
    offline.command.payload = { ...offline.command.payload, offline: true };
    await expect(
      db.commit(loaded.revision, offline.command, offline.applied.state, offline.applied.result),
    ).rejects.toThrow(/Solo quien hizo la solicitud/);
    // Aprobada en vez de retirada, sin fecha de retiro o con la solicitud cambiada.
    await expect(forge((request) => (request.status = 'approved'))).rejects.toThrow(/conservarse/);
    await expect(forge((request) => delete request.withdrawnAt)).rejects.toThrow(/conservarse/);
    await expect(forge((request) => (request.notes = 'Otra cosa'))).rejects.toThrow(/conservarse/);
    expect((await db.load()).state.requests.find((item) => item.id === requestId)?.status).toBe('pending');
    // El válido pasa, y repetir el mismo comando no lo aplica dos veces.
    const valid = build(cashier);
    await db.commit(loaded.revision, valid.command, valid.applied.state, valid.applied.result);
    await db.commit(loaded.revision, valid.command, valid.applied.state, valid.applied.result);
    const stored = (await db.load()).state.requests.find((item) => item.id === requestId)!;
    expect(stored.withdrawnAt).toBeTruthy();
    expect(stored.status).toBe('rejected');
  });
});
