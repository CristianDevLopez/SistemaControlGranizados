import assert from 'node:assert/strict';
import { PgBackend } from '../tests/support/backend.ts';
import { SupabaseBackend } from '../src/server/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, support, ids, cmd, NOW } from '../tests/support/fixture.ts';
import { mergeSnapshot } from '../src/lib/incremental-sync.ts';
import { applyCommand } from '../src/domain/engine.ts';

// Exercise the deployed cache/RPC selection against migrated, in-memory PostgreSQL.
// Authentication, receipts and leases use the usual test fixture. Byte counts
// cover the RPCs below and the gateway response body, excluding headers/transport.
const db = await PgBackend.create();
const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
const queries: Record<string, string[]> = {
  dexter_branch_read_state: ['p_branch'],
  dexter_branch_read_state_packed: ['p_branch', 'p_history'],
  dexter_branch_read_staff_view: ['p_branch', 'p_bootstrap'],
  dexter_branch_read_counter: ['p_branch', 'p_scope'],
  dexter_branch_read_checkout: ['p_branch', 'p_scope'],
  dexter_branch_read_delta: ['p_branch', 'p_since'],
  dexter_branch_security: ['p_branch', 'p_action', 'p_payload'],
  dexter_branch_commit: ['p_branch', 'p_revision', 'p_command', 'p_state', 'p_result'],
};
let calls: { name: string; bytes: number }[] = [];
function worker() {
  const client = {
    async rpc(name: string, args: Record<string, unknown>) {
      const keys = queries[name];
      assert.ok(keys, name);
      const result = await db.db.query<{ value: unknown }>(
        `select public.${name}(${keys.map((_, i) => '$' + (i + 1)).join(',')}) as value`,
        keys.map((key) => args[key]),
      );
      const data = result.rows[0].value;
      calls.push({ name: String(args.p_action ?? name.replace('dexter_branch_', '')), bytes: bytes(data) });
      return { data, error: null };
    },
  };
  const backend = new SupabaseBackend(client as never, () => client as never);
  const root = new PgBackend(db.db);
  root.tokens = db.tokens;
  root.forBranch = (branch) => {
    const scoped = db.forBranch(branch);
    const real = backend.forBranch(branch);
    return Object.assign(scoped, {
      load: () => real.load(),
      loadSync: (since: number, staff?: boolean) => real.loadSync!(since, staff),
      ...(real.loadStaffSnapshot && { loadStaffSnapshot: () => real.loadStaffSnapshot!() }),
      loadCounter: real.loadCounter.bind(real),
      revision: () => real.revision(),
      commit: real.commit.bind(real),
    });
  };
  return createGateway({ backend: root, allowedOrigins: [], now: () => new Date(NOW) });
}

try {
  const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  await db.db.query(
    `insert into public.audit(id,branch_id,data)
     select id,$1,jsonb_build_object('id',id,'eventId',gen_random_uuid(),'by',$2::uuid,'deviceId',$3::uuid,
       'at','2026-01-01T10:00:00.000Z','action',case when n=1 then 'resolve_count' else 'update_order' end,
       'detail',repeat('Historial sintético. ',12))
     from (select n,gen_random_uuid() id from generate_series(1,10000) n) h`,
    [branch, admin.id, admin.deviceId],
  );
  await db.db.query(
    `update public.settings set data=data || '{"v4Enabled":true,"v5":{"activatedAt":"2026-01-01T00:00:00Z"}}' where branch_id=$1`,
    [branch],
  );
  if (process.argv.includes('--history')) {
    const initial = (await db.forBranch(branch).load()).state;
    const order = applyCommand(
      initial,
      cmd('create_order', {
        lines: [{ flavorId: ids.flavor, sizeId: initial.sizes[0].id, quantity: 2 }],
      }),
      cashier,
      NOW,
    ).state.orders[0];
    const oldShift = crypto.randomUUID();
    await db.db.query('insert into public.shifts(id,branch_id,data) values($1,$2,$3)', [
      oldShift,
      branch,
      { ...initial.shifts[0], id: oldShift, status: 'closed', cashierId: admin.id, closedAt: NOW },
    ]);
    await db.db.query(
      `insert into public.orders(id,branch_id,data)
      select id,$1,$2::jsonb || jsonb_build_object('id',id,'number',n::text,'status','paid','paidAt',$3::text,'shiftId',$4::uuid)
      from (select n,gen_random_uuid() id from generate_series(1,500) n) sample`,
      [branch, order, NOW, oldShift],
    );
    await db.db.query(
      `insert into public.payments(id,branch_id,data)
      select pid,$1,jsonb_build_object('id',pid,'eventId',gen_random_uuid(),'orderId',id,'shiftId',$2::uuid,
        'type','cash','amount',total,'at',$3::text,'cashierId',$4::uuid)
      from (select id,data->'total' total,gen_random_uuid() pid from public.orders where shift_id=$2) sample`,
      [branch, oldShift, NOW, admin.id],
    );
    await db.db.query(
      `insert into public.stock(id,branch_id,data)
      select id,$1,jsonb_build_object('id',id,'eventId',gen_random_uuid(),'article',
      case when n%5=0 then 'liquid:'||$2::text else 'supply:sample' end,'quantity',-1,'at',$3::text)
      from (select n,gen_random_uuid() id from generate_series(1,2500) n) sample`,
      [branch, ids.flavor, NOW],
    );
  }
  const bootstrap = { protocol: 6, pendingCommandIds: [], pendingConfigVersions: [] };
  const steps: object[] = [];
  async function call(
    server: ReturnType<typeof worker>,
    step: string,
    actor: typeof cashier,
    path: string,
    body?: unknown,
  ) {
    calls = [];
    const response = await server(
      new Request('http://localhost/dexter/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: 'Bearer ' + actor.id,
          'x-branch-id': branch,
          'x-device-id': actor.deviceId,
          'x-device-token': 'test-device-token',
          'content-type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    const raw = await response.text();
    assert.equal(response.status, 200, raw.slice(0, 200));
    const data = JSON.parse(raw);
    if (data.results) assert.equal(data.results[0].status, 'accepted', data.results[0].message);
    steps.push({
      step,
      rpc: calls.map((c) => c.name),
      rpcBytes: calls.reduce((n, c) => n + c.bytes, 0),
      clientBytes: Buffer.byteLength(raw),
    });
    return data;
  }
  const first = worker(),
    second = worker();
  const a = await call(first, 'A abre en frío', cashier, 'snapshot', bootstrap);
  const b = await call(second, 'B abre en frío', support, 'snapshot', bootstrap);
  const sale = cmd(
    'create_order',
    { lines: [{ flavorId: ids.flavor, sizeId: a.state.sizes[0].id, quantity: 1 }], cashDraft: true },
    support,
    { branchId: branch },
  );
  const created = await call(second, 'B crea pedido', support, 'commands', { commands: [sale] });
  const orderId = created.results[0].referenceId;
  await call(second, 'B envía a caja', support, 'commands', {
    commands: [cmd('send_order', { orderId }, support, { branchId: branch })],
  });
  const visible = mergeSnapshot(
    a,
    await call(first, 'A recibe el pedido', cashier, 'sync?since=' + a.revision),
  );
  assert.ok(visible.state.orders.some((o) => o.id === orderId));
  const payment = cmd('pay', { orderId, deliver: true }, cashier, { branchId: branch });
  const checkout = process.argv.includes('--warm') ? first : worker();
  const paid = await call(checkout, 'A cobra y entrega', cashier, 'commands', { commands: [payment] });
  const retry = await call(worker(), 'A reintenta el mismo cobro', cashier, 'commands', {
    commands: [payment],
  });
  assert.deepEqual(paid.results, retry.results);
  const confirmed = mergeSnapshot(
    b,
    await call(second, 'B recibe cobro', support, 'sync?since=' + b.revision),
  );
  assert.ok(confirmed.state.orders.some((o) => o.id === orderId && o.status === 'paid'));
  const reconnect = await call(
    worker(),
    'A reconecta con cambios, proceso frío',
    cashier,
    'sync?since=' + visible.revision,
  );
  assert.equal(reconnect.revision, confirmed.revision);
  for (const [server, actor, label] of [
    [first, cashier, 'A'],
    [second, support, 'B'],
  ] as const)
    assert.ok(
      (await call(server, label + ' en reposo', actor, 'sync?since=' + confirmed.revision)).unchanged,
    );
  const oldStaff = await call(worker(), 'Caja antigua abre por GET en frío', cashier, 'snapshot');
  assert.ok(
    oldStaff.state.orders.some(
      (o: { id: string; status: string }) => o.id === orderId && o.status === 'paid',
    ),
  );
  assert.equal(oldStaff.state.audit.length, 0);
  const oldAdmin = await call(worker(), 'Cliente antiguo abre en frío', admin, 'snapshot');
  assert.ok(oldAdmin.state.audit.length >= 10000);
  console.log(JSON.stringify(steps, null, 2));
} finally {
  await db.db.close();
}
