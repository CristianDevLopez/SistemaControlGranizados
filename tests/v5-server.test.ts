import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { admin, other, cashier, support, ids, NOW, cmd } from './support/fixture.ts';
import { globalArticles, machines, packageArticle } from '../src/domain/v5-inventory.ts';
import { stockBalances } from '../src/domain/engine.ts';
import type { Actor } from '../src/domain/types.ts';
let backend: PgBackend, gateway: ReturnType<typeof createGateway>;
beforeAll(async () => {
  backend = await PgBackend.create();
  gateway = createGateway({ backend, allowedOrigins: [], now: () => new Date(NOW) });
}, 60000);
afterAll(async () => {
  await backend?.db.close();
});
async function preview(actor: Actor = cashier) {
  const response = await gateway(
    new Request('http://localhost/dexter/opening-preview', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + actor.id,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
      },
      body: JSON.stringify({ shiftId: ids.shift }),
    }),
  );
  return { status: response.status, body: await response.json() };
}
it('la apertura permanece a ciegas hasta presentar su primer intento y solo caja ve el segundo', async () => {
  expect((await preview()).status).toBe(403);
  await backend.db.query("update public.shifts set data=jsonb_set(data,'{blindOpening}',$2) where id=$1", [
    ids.shift,
    { status: 'recount', countIds: [crypto.randomUUID()] },
  ]);
  const result = await preview();
  expect(result.status).toBe(200);
  expect(result.body.cash).toBe(20000);
  expect((await preview(support)).status).toBe(403);
  expect((await preview(admin)).status).toBe(403);
});

async function post(route: string, body: unknown, actor: Actor = cashier) {
  const response = await gateway(
    new Request('http://localhost/dexter/' + route, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + actor.id,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}
async function command(type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor = cashier) {
  const s = await backend.load();
  const result = await post(
    'commands',
    { commands: [cmd(type, payload, actor, { configVersion: s.state.settings[0].version })] },
    actor,
  );
  expect(result.body.results[0].status, JSON.stringify(result.body)).toBe('accepted');
  return result.body.results[0];
}
it('el arqueo global de caja se aprueba en la API y el agregado conserva su referencia sin duplicar ajustes', async () => {
  await backend.db.exec("update public.settings set data=jsonb_set(data,'{v4Enabled}','true')");
  let { state } = await backend.load();
  const payload = {
    action: 'global_count',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(
      globalArticles(state)
        .filter((a) => !a.id.startsWith('liquid:'))
        .map((a) => [a.id, a.id.startsWith('candy_pack:') ? 4 : 0]),
    ),
    machineLevels: Object.fromEntries(machines(state).map((m) => [m.id, 0.5])),
  };
  await command('v4', payload);
  await command('v4', payload);
  state = (await backend.load()).state;
  const requestId = state.shifts[0].v5GlobalRequestId;
  await command(
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Arqueo físico verificado' },
    admin,
  );
  // PR #49: la referencia se propone en Configuración y la aprueba otro admin.
  const countId = state.requests.find((r) => r.id === requestId)!.referenceId;
  const proposal = await command('v4', { action: 'inventory_reference', countId }, admin);
  await command('resolve_change', { requestId: proposal.referenceId, approve: true }, other);
  await command('v4', { action: 'open_candy', shiftId: ids.shift, presentationId: 'supply:cintas' });
  state = (await backend.load()).state;
  const aggregate = (await backend.security('telegram_context', { at: NOW })).forecast;
  expect(aggregate.balances[packageArticle('supply:cintas')]).toBe(
    stockBalances(state)[packageArticle('supply:cintas')],
  );
  expect(aggregate.balances['supply:cintas']).toBe(stockBalances(state)['supply:cintas']);
  expect(stockBalances(state)[packageArticle('supply:cintas')]).toBe(3);
  expect(state.counts.filter((c) => c.global && !c.revisesId)).toHaveLength(2);
});
it('un segundo equipo consulta sin editar hasta liberar o vencer el bloqueo y no carga historial', async () => {
  const created = await command('create_order', {
    lines: [{ flavorId: ids.flavor, sizeId: (await backend.load()).state.sizes[0].id, quantity: 1 }],
  });
  const orderId = created.referenceId;
  const fullReads = vi.spyOn(PgBackend.prototype, 'load');
  expect((await post('order-lease', { orderId, action: 'acquire' })).body.allowed).toBe(true);
  expect(fullReads).not.toHaveBeenCalled();
  fullReads.mockRestore();
  expect((await post('order-lease', { orderId, action: 'acquire' }, admin)).body).toMatchObject({
    allowed: false,
    owner: cashier.name,
  });
  const lease = await backend.security('order_lease', {
    orderId,
    action: 'check',
    deviceId: admin.deviceId,
    actorId: admin.id,
  });
  expect(lease.allowed).toBe(false);
  await post('order-lease', { orderId, action: 'release' }, admin);
  expect((await post('order-lease', { orderId, action: 'acquire' }, admin)).body.allowed).toBe(false);
  await post('order-lease', { orderId, action: 'release' });
  expect((await post('order-lease', { orderId, action: 'acquire' }, admin)).body.allowed).toBe(true);
  await backend.db.exec("update private.order_edit_leases set expires_at=now()-interval '1 second'");
  expect((await post('order-lease', { orderId, action: 'acquire' })).body.allowed).toBe(true);
  const permissions = await backend.db.query<{ allowed: boolean }>(
    "select has_table_privilege('authenticated','private.order_edit_leases','SELECT') as allowed",
  );
  expect(permissions.rows[0].allowed).toBe(false);
});

it('la receta programada se activa y persiste con una venta acotada sin tareas de fondo', async () => {
  const { state } = await backend.load();
  const proposal = await command(
    'v4',
    {
      action: 'recipe',
      sizeId: state.sizes[0].id,
      recipe: { 'supply:cintas': 2 },
      effectiveOn: '2026-10-24',
    },
    admin,
  );
  await command('resolve_change', { requestId: proposal.referenceId, approve: true }, other);
  const at = '2026-10-24T15:00:00Z';
  const future = createGateway({ backend, allowedOrigins: [], now: () => new Date(at) });
  const updated = (await backend.load()).state;
  const newShiftId = crypto.randomUUID();
  const oldShift = (await backend.load()).state.shifts.find((s) => s.status === 'open')!;
  await backend.db.query('update public.shifts set data=data||$1 where id=$2', [
    { status: 'closed', closedAt: at },
    oldShift.id,
  ]);
  await backend.db.query('insert into public.shifts(id,branch_id,data)values($1,$2,$3)', [
    newShiftId,
    (await backend.platform(admin.id, 'access')).legacyBranchId,
    {
      ...oldShift,
      id: newShiftId,
      status: 'open',
      openedAt: at,
      requestedAt: at,
      closedAt: undefined,
      businessDate: undefined,
      operationalCutoffMinutes: undefined,
      operationalExpiresAt: undefined,
    },
  ]);
  await backend.db.exec('update private.branch_runtime set revision=revision+1');
  const response = await future(
    new Request('http://localhost/dexter/commands', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + cashier.id,
        'x-device-id': cashier.deviceId,
        'x-device-token': 'test-device-token',
      },
      body: JSON.stringify({
        commands: [
          cmd(
            'create_order',
            { lines: [{ flavorId: ids.flavor, sizeId: updated.sizes[0].id, quantity: 1 }] },
            cashier,
            { at, shiftId: newShiftId, configVersion: updated.settings[0].version },
          ),
        ],
      }),
    }),
  );
  expect((await response.json()).results[0].status).toBe('accepted');
  const final = (await backend.load()).state;
  expect(final.settings[0].v4?.recipes?.[state.sizes[0].id]).toEqual({ 'supply:cintas': 2 });
  expect(final.settings[0].v5?.scheduledCatalog).toHaveLength(0);
  expect(final.audit.filter((a) => a.action === 'catalog_effective')).toHaveLength(1);
});
