import { beforeAll, beforeEach, afterEach, it, expect } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import {
  applyCommand,
  shiftCountArticles,
  stockBalances,
  visibleClosingPreview,
} from '../src/domain/engine.ts';
import { counterChanges } from '../src/server/counter-state.ts';
import { admin, other, cashier, ids, NOW, cmd, fixture } from './support/fixture.ts';
import type { Actor, Command, State } from '../src/domain/types.ts';
let root: PgBackend,
  store: PgBackend,
  api: ReturnType<typeof createGateway>,
  branchId: string,
  time = Date.parse(NOW);
beforeEach(async () => {
  root = await PgBackend.create();
  branchId = (await root.platform(admin.id, 'access')).legacyBranchId;
  store = root.forBranch(branchId);
  api = createGateway({ backend: root, allowedOrigins: [], now: () => new Date(time) });
}, 60000);
afterEach(async () => {
  await root?.db.close();
});
beforeEach(async () => {
  time = Date.parse(NOW);
  await root.db.exec(
    'delete from public.command_receipts; delete from public.stock; delete from public.bags; delete from public.packages; delete from public.requests; delete from public.notifications; delete from public.audit; delete from public.counts;',
  );
  const s = fixture();
  s.settings[0].v4Enabled = true;
  s.settings[0].bagOunces = 202.88;
  s.settings[0].v5 = { activatedAt: '2026-10-22T16:00:00.000Z', bagLossOunces: 2.9 };
  await root.db.query('update public.settings set data=$1 where branch_id=$2', [s.settings[0], branchId]);
  await root.db.query('update public.shifts set data=$1 where id=$2', [s.shifts[0], ids.shift]);
  for (const [article, quantity] of Object.entries({
    ['sealed_bag:' + ids.flavor]: 15,
    ['liquid:' + ids.flavor]: 270.51,
  })) {
    const id = crypto.randomUUID();
    await root.db.query('insert into public.stock(id,branch_id,data) values($1,$2,$3)', [
      id,
      branchId,
      {
        id,
        eventId: crypto.randomUUID(),
        article,
        quantity,
        at: '2026-10-22T16:00:00.000Z',
        reason: 'initial',
        by: admin.id,
        referenceId: ids.shift,
      },
    ]);
  }
});
async function send(actor: Actor, payload: Record<string, unknown>, command?: Command) {
  const loaded = await store.load();
  time += 1000;
  command ??= {
    ...cmd('v4', payload, actor, {
      at: new Date(time).toISOString(),
      configVersion: loaded.state.settings[0].version,
    }),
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
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.results[0];
}
async function opened() {
  const loaded = await store.load();
  const command = {
    ...cmd('open_bag', { flavorId: ids.flavor, levelBefore: 'below_minimum', schemaVersion: 6 }, cashier, {
      at: new Date(time).toISOString(),
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const result = await send(cashier, {}, command);
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  return result.referenceId as string;
}
async function requested(actor: Actor = cashier) {
  const id = await opened();
  const result = await send(actor, {
    action: 'request_opening_void',
    kind: 'bag',
    openingId: id,
    reason: 'Se tocó sin querer',
    ...(actor.id === cashier.id ? { offline: true } : {}),
  });
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  return { openingId: id, requestId: result.referenceId as string };
}

it('A-11 el gateway conserva apertura, caja e inventario si se intenta cerrar antes de contar', async () => {
  const { state } = await store.load();
  const shift = state.shifts[0];
  shift.blindOpening = { status: 'pending', depth: 'simple' };
  shift.visibleClosing = true;
  await root.db.query('update public.shifts set data=$1 where id=$2', [shift, ids.shift]);
  const issue = async (type: Command['type'], payload: Command['payload']) =>
    send(
      cashier,
      {},
      {
        ...cmd(type, { shiftId: ids.shift, ...payload }, cashier, {
          at: new Date(time + 1000).toISOString(),
          configVersion: state.settings[0].version,
        }),
        branchId,
      },
    );

  const blocked = await issue('submit_closing', {});
  expect(blocked.status).not.toBe('accepted');
  expect(blocked.message).toMatch(/Completa la apertura/);
  const unchanged = (await store.load()).state;
  expect(unchanged.shifts).toEqual(state.shifts);
  expect(unchanged.stock).toEqual(state.stock);
  expect(unchanged.payments).toEqual(state.payments);

  const items = (kind: 'opening' | 'closing') =>
    Object.fromEntries(
      shiftCountArticles(state, shift, kind).map(({ id }) => [id, stockBalances(state)[id] ?? 0]),
    );
  const opened = await issue('submit_blind_count', {
    kind: 'opening',
    attempt: 1,
    cash: shift.base,
    items: items('opening'),
  });
  expect(opened.status).toBe('accepted');
  expect((await send(cashier, { action: 'start_closing', shiftId: shift.id })).status).toBe('accepted');
  const openedState = (await store.load()).state;
  const preview = visibleClosingPreview(openedState, openedState.shifts[0]);
  const count = await issue('submit_blind_count', {
    kind: 'closing',
    attempt: 1,
    blind: true,
    cash: shift.base,
    items: preview.expectedItems,
  });
  expect(count.status).toBe('accepted');
  expect(
    await issue('submit_closing', {
      countId: count.referenceId,
      retained: shift.base,
      sent: 0,
      verified: true,
      cashTotal: 0,
      transferTotal: 0,
    }),
  ).toMatchObject({ status: 'accepted' });
  expect((await store.load()).state.shifts[0].status).toBe('closed');
});

it('cajero offline, aprobación independiente y reintento pasan por API y PostgreSQL', async () => {
  const r = await requested(),
    loaded = await store.load();
  expect(stockBalances(loaded.state)['sealed_bag:' + ids.flavor]).toBe(14);
  const command = {
    ...cmd('v4', { action: 'review_opening_void', requestId: r.requestId, approve: true }, other, {
      at: new Date(time + 1000).toISOString(),
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const result = await send(other, {}, command);
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  const once = (await store.load()).state;
  expect(stockBalances(once)['sealed_bag:' + ids.flavor]).toBe(15);
  expect(stockBalances(once)['liquid:' + ids.flavor]).toBeCloseTo(270.51, 6);
  expect((await send(other, {}, command)).status).toBe('accepted');
  expect((await store.load()).state.stock).toEqual(once.stock);
});

it('el cajero retira su solicitud por API y PostgreSQL: queda «Retirada» y el inventario no cambia', async () => {
  const r = await requested(),
    loaded = await store.load();
  const withdraw = (actor: Actor) => ({
    ...cmd('withdraw_request', { requestId: r.requestId }, actor, {
      at: new Date(time + 1000).toISOString(),
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  });
  const refused = await send(other, {}, withdraw(other));
  expect(refused).toMatchObject({
    message: 'Solo quien hizo la solicitud puede retirarla.',
    code: 'FORBIDDEN',
    finalRejection: true,
  });
  const result = await send(cashier, {}, withdraw(cashier));
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  const after = (await store.load()).state;
  const request = after.requests.find((item) => item.id === r.requestId)!;
  expect(request).toMatchObject({ status: 'rejected', reviewedBy: cashier.id });
  expect(request.withdrawnAt).toBeTruthy();
  expect(stockBalances(after)).toEqual(stockBalances(loaded.state));
  expect(after.bags.find((bag) => bag.id === r.openingId)?.voidedAt).toBeUndefined();
});

it('el commit rechaza una reversión alterada y conserva la solicitud pendiente', async () => {
  const r = await requested(),
    loaded = await store.load(),
    at = new Date(time + 1000).toISOString();
  const command = {
    ...cmd('v4', { action: 'review_opening_void', requestId: r.requestId, approve: true }, other, {
      at,
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const candidate = applyCommand(loaded.state, command, other, at),
    changes = counterChanges(loaded.state, candidate.state);
  changes.stock![0].quantity = 2;
  await expect(store.commit(loaded.revision, command, changes, candidate.result)).rejects.toThrow(
    /revertir exactamente/,
  );
  const final = (await store.load()).state;
  expect(final.requests.find((r) => r.openingVoid)?.status).toBe('pending');
  expect(final.bags[0].voidedAt).toBeUndefined();
});

it('restaura la bolsa anterior por API y PostgreSQL impide falsificar su cierre', async () => {
  const id = crypto.randomUUID();
  await root.db.query('insert into public.bags(id,branch_id,data) values($1,$2,$3)', [
    id,
    branchId,
    {
      id,
      flavorId: ids.flavor,
      ounces: 199.98,
      openedAt: '2026-10-23T15:00:00.000Z',
      by: cashier.id,
      shiftId: ids.shift,
    },
  ]);
  const r = await requested(),
    loaded = await store.load(),
    at = new Date(time + 1000).toISOString();
  const command = {
    ...cmd('v4', { action: 'review_opening_void', requestId: r.requestId, approve: true }, other, {
      at,
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const candidate = applyCommand(loaded.state, command, other, at),
    changes = counterChanges(loaded.state, candidate.state);
  changes.bags!.find((b) => b.id === id)!.exhaustedAt = NOW;
  await expect(store.commit(loaded.revision, command, changes, candidate.result)).rejects.toThrow(
    /cierre original/,
  );
  const result = await send(other, { action: 'review_opening_void', requestId: r.requestId, approve: true });
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  expect((await store.load()).state.bags.find((b) => b.id === id)?.exhaustedAt).toBeUndefined();
});

it('PostgreSQL impide aprobar una solicitud propia y bloquea un conteo aprobado concurrente', async () => {
  const r = await requested(admin),
    loaded = await store.load(),
    at = new Date(time + 1000).toISOString();
  const command = {
    ...cmd('v4', { action: 'review_opening_void', requestId: r.requestId, approve: true }, other, {
      at,
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const candidate = applyCommand(loaded.state, command, other, at),
    changes = counterChanges(loaded.state, candidate.state);
  await expect(
    store.commit(loaded.revision, { ...command, actorId: admin.id }, changes, candidate.result),
  ).rejects.toThrow(/otro administrador/);
  const id = crypto.randomUUID();
  await root.db.query('insert into public.counts(id,branch_id,data) values($1,$2,$3)', [
    id,
    branchId,
    {
      id,
      kind: 'audit',
      by: other.id,
      at,
      approvedAt: at,
      items: { ['sealed_bag:' + ids.flavor]: 14 },
      notes: 'Conteo posterior',
    },
  ]);
  await expect(store.commit(loaded.revision, command, changes, candidate.result)).rejects.toThrow(
    /Ya hubo un conteo/,
  );
});

it('solicitar y rechazar no admiten movimientos ni resoluciones falsificadas por SQL', async () => {
  const r = await requested(),
    loaded = await store.load(),
    at = new Date(time + 1000).toISOString();
  const command = {
    ...cmd('v4', { action: 'review_opening_void', requestId: r.requestId, approve: false }, other, {
      at,
      configVersion: loaded.state.settings[0].version,
    }),
    branchId,
  };
  const candidate = applyCommand(loaded.state, command, other, at),
    changes = counterChanges(loaded.state, candidate.state);
  changes.stock = [{ ...loaded.state.stock[0], id: crypto.randomUUID(), eventId: command.id }];
  await expect(store.commit(loaded.revision, command, changes, candidate.result)).rejects.toThrow(
    /no mueve inventario/,
  );
  const rejected = await send(other, {
    action: 'review_opening_void',
    requestId: r.requestId,
    approve: false,
  });
  expect(rejected.status, JSON.stringify(rejected)).toBe('accepted');
});
