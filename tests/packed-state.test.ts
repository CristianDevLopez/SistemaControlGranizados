import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { operationalHistory } from '../src/domain/operational-history.ts';
import { PgBackend } from './support/backend.ts';
import { PgliteSupabase } from './support/supabase-pglite.ts';
import { admin, cashier, ids, NOW, cmd } from './support/fixture.ts';

const rpc = 'dexter_branch_read_state_packed';
const uid = () => crypto.randomUUID();
const pending = uid(),
  device = uid(),
  kept = uid(),
  later = uid();
let pg: PgBackend, branch: string, second: string, orderId: string;

async function request(client: PgliteSupabase, actor: typeof admin, route: string, body: unknown) {
  const gateway = createGateway({ backend: client.backend(), allowedOrigins: [], now: () => new Date(NOW) });
  const response = await gateway(
    new Request('http://localhost/dexter/' + route, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + client.token(actor.id),
        'x-branch-id': branch,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
  const result = await response.json();
  expect(response.status, JSON.stringify(result).slice(0, 180)).toBe(200);
  return result;
}
const body = (hasPending = false) => ({
  protocol: 6,
  pendingCommandIds: hasPending ? [pending] : [],
  pendingConfigVersions: hasPending ? [12345] : [],
});
const original = async () =>
  (await pg.db.query<any>('select public.dexter_branch_read_state($1) val', [branch])).rows[0].val;
function previous(client: PgliteSupabase) {
  const live = client.rpc.bind(client);
  vi.spyOn(client, 'rpc').mockImplementation((name, args) =>
    name === rpc
      ? Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'No existe la función' } })
      : live(name, args),
  );
}
beforeAll(async () => {
  pg = await PgBackend.create();
  const access = await pg.platform(admin.id, 'access');
  branch = access.legacyBranchId;
  second = (
    await pg.platform(admin.id, 'branch_create', {
      businessId: access.businesses[0].id,
      name: 'Otro local',
      city: 'Medellín',
    })
  ).id;
  const agent = new PgliteSupabase(pg.db);
  const created = await request(agent, cashier, 'commands', {
    commands: [
      cmd(
        'create_order',
        { lines: [{ flavorId: ids.flavor, sizeId: (await pg.load()).state.sizes[0].id, quantity: 1 }] },
        cashier,
        { branchId: branch },
      ),
    ],
  });
  orderId = created.results[0].referenceId;
  const payment = cmd('pay', { orderId, deliver: true }, cashier, { branchId: branch });
  const paid = await request(agent, cashier, 'commands', { commands: [payment] });
  expect(paid.results[0].status).toBe('accepted');
  const repeat = await request(agent, cashier, 'commands', { commands: [payment] });
  expect(repeat.results[0].status).toBe('accepted');
  expect((await original()).state.payments).toHaveLength(1);
  const prices = Object.fromEntries(
    Array.from({ length: 80 }, (_, i) => ['insumo-' + i, i === 0 ? null : i + 5]),
  );
  await pg.db.query(
    `insert into public.orders(id,branch_id,data)
 select other,$1,(o.data-'componentCosts') || jsonb_build_object('id',other) ||
 case when n=1 then '{}'::jsonb when n=2 then '{"componentCosts":null}'::jsonb
 else jsonb_build_object('componentCosts',$3::jsonb) end
 from public.orders o cross join (select gen_random_uuid() other,n from generate_series(1,75) n) k
 where o.branch_id=$1 and o.id=$2`,
    [branch, orderId, prices],
  );
  await pg.db.query(
    `insert into public.audit(id,branch_id,data)
 select id,$1,jsonb_build_object('id',id,'eventId',id,'at',$2::text,'detail',repeat('historial',100))
 from (select gen_random_uuid() id from generate_series(1,600)) a`,
    [branch, NOW],
  );
  const insert = async (table: 'audit' | 'parameters' | 'stock', row: object, local = branch) => {
    const id = uid();
    await pg.db.query(`insert into public.${table}(id,branch_id,data) values($1,$2,$3)`, [
      id,
      local,
      { id, ...row },
    ]);
  };
  for (const ev of [
    { eventId: pending },
    { eventId: kept },
    { inventoryAdjustment: {} },
    { receiptReview: {} },
    { purchaseDownloads: [] },
    { eventId: later, at: '2026-11-03T17:00:00.000Z' },
    { at: '2026-11-03T17:00:00.000Z' },
  ])
    await insert('audit', { eventId: uid(), deviceId: device, at: '2026-11-03T16:00:00.000Z', ...ev });
  const old = uid();
  for (const at of ['2026-11-02T23:00:00.000-05:00', '2026-11-03T01:00:00.000Z'])
    await insert('audit', { deviceId: old, eventId: uid(), at });
  await insert('stock', { eventId: kept, article: 'test', quantity: 1, at: NOW });
  for (const version of [12345, 12346]) await insert('parameters', { kind: 'catalog', version });
  await insert('parameters', { kind: 'catalog', version: 12345 }, second);
  await insert('audit', { eventId: pending, deviceId: device, at: NOW }, second);
}, 60000);
afterAll(async () => pg?.db.close());

it('reconstruye todos los pedidos, los costos nulos y las 25 colecciones antes de usarlos', async () => {
  const client = new PgliteSupabase(pg.db);
  const reader = client.backend().forBranch(branch);
  const baseline = await original();
  const next = await reader.load({ enrich: false });
  expect(next).toEqual(baseline);
  const size = client.calls.find((call) => call.name === rpc)!.bytes;
  const full = Buffer.byteLength(JSON.stringify(baseline));
  expect(size).toBeLessThan(full - 50000);
  if (process.env.DEXTER_MEASURE) console.log('Estado íntegro', { full, size });
  const cost = next.state.orders.find((o) => o.componentCosts?.['insumo-2'])!.componentCosts!;
  cost['insumo-2'] = 99999;
  expect(await reader.load({ enrich: false })).toEqual(baseline);
});

it.each([false, true])('inicio admin igual al de la base previa con pendientes=%s', async (flag) => {
  const legacy = new PgliteSupabase(pg.db),
    client = new PgliteSupabase(pg.db);
  previous(legacy);
  const prior = await request(legacy, admin, 'snapshot', body(flag));
  const next = await request(client, admin, 'snapshot', body(flag));
  expect(next).toEqual(prior);
  expect(next.state.audit.some((e: any) => e.eventId === pending)).toBe(flag);
  expect(next.state.audit.some((e: any) => e.eventId === kept)).toBe(true);
  expect(next.state.parameters.some((e: any) => e.version === 12345)).toBe(flag);
  expect(client.reads().names).toContain(rpc);
  expect(client.reads().names).not.toContain('dexter_branch_read_state');
  expect(client.reads().bytes).toBeLessThan(legacy.reads().bytes / 2);
  if (process.env.DEXTER_MEASURE)
    console.log('Inicio admin', { flag, before: legacy.reads().bytes, after: client.reads().bytes });
});

it('aísla caché de inicio, pendientes, otros locales, cambios y escrituras', async () => {
  const client = new PgliteSupabase(pg.db),
    root = client.backend(),
    reader = root.forBranch(branch);
  const full = await original();
  const a = await reader.loadAdminSnapshot!([], []);
  expect(operationalHistory(a.state)).toEqual(operationalHistory(full.state));
  await reader.loadAdminSnapshot!([], []);
  const count = () => client.reads().names.filter((n) => n === rpc).length;
  expect(count()).toBe(1);
  const b = await reader.loadAdminSnapshot!([pending], [12345]);
  expect(b.state.parameters.some((x) => x.version === 12345)).toBe(true);
  expect(b.state.audit.filter((x) => x.eventId === pending)).toHaveLength(1);
  expect(count()).toBe(2);
  expect((await reader.loadAdminSnapshot!([], [])).state.audit.some((x) => x.eventId === pending)).toBe(
    false,
  );
  const foreign = await root.forBranch(second).loadAdminSnapshot!([], []);
  expect(foreign.state.orders).toEqual([]);
  expect(foreign.state.audit.some((x) => x.eventId === kept)).toBe(false);
  await pg.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
  expect((await reader.loadAdminSnapshot!([], [])).revision).toBe(full.revision + 1);
  expect(count()).toBe(4);
  expect(await reader.load({ enrich: false })).toEqual(await original());
  expect(count()).toBe(5);
});

it('conserva la respuesta de empleado y restringe la nueva RPC al servidor', async () => {
  const client = new PgliteSupabase(pg.db);
  const response = await request(client, cashier, 'snapshot', body());
  expect(response.state.orders.every((o: any) => !('componentCosts' in o))).toBe(true);
  expect(client.reads().names).toContain('dexter_branch_read_staff_compact');
  expect(client.reads().names).not.toContain(rpc);
  const { rows } = await pg.db.query(
    `select has_function_privilege('anon',$1,'execute') as anon,
 has_function_privilege('authenticated',$1,'execute') as usuario,
 has_function_privilege('service_role',$1,'execute') as servidor`,
    ['public.' + rpc + '(uuid,jsonb)'],
  );
  expect(rows).toEqual([{ anon: false, usuario: false, servidor: true }]);
});

it('comparte solo arranques simultáneos sin cola y mantiene cada dispositivo aislado', async () => {
  const client = new PgliteSupabase(pg.db);
  const root = client.backend();
  const start = (ids: string[] = [], versions: number[] = []) =>
    root.forBranch(branch).loadAdminSnapshot!(ids, versions);
  const [a, b, queued, employee] = await Promise.all([
    start(),
    start(),
    start([pending], [12345]),
    root.forBranch(branch).loadStaffSnapshot!(),
  ]);
  expect(a).toEqual(b);
  expect(a.state.audit.some((row) => row.eventId === pending)).toBe(false);
  expect(queued.state.audit.some((row) => row.eventId === pending)).toBe(true);
  expect(queued.state.parameters.some((row) => row.version === 12345)).toBe(true);
  expect(employee.state.audit.some((row) => row.eventId === pending)).toBe(false);
  expect(client.reads().names.filter((name) => name === rpc)).toHaveLength(2);
  expect(client.reads().names).toContain('dexter_branch_read_staff_compact');
  a.state.orders.length = 0;
  expect(b.state.orders.length).toBeGreaterThan(0);
  expect(await start()).toEqual(b);
});

it('rechaza errores de permisos sin reintentar el estado previo ni aceptar índices inválidos', async () => {
  const client = new PgliteSupabase(pg.db);
  const spy = vi.spyOn(client, 'rpc');
  const store = client.backend().forBranch(branch);
  const full = await original();
  spy.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'denegado' } });
  await expect(store.loadAdminSnapshot!([pending], [])).rejects.toMatchObject({ code: '42501' });
  spy.mockResolvedValueOnce({
    data: { ...full, costs: [], state: { ...full.state, orders: [{ componentCosts: 1 }] } },
    error: null,
  });
  await expect(store.loadAdminSnapshot!([pending], [])).rejects.toThrow('Índice de costos inválido');
  expect(spy).toHaveBeenCalledTimes(2);
});
