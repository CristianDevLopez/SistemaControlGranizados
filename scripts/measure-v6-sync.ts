import { PgBackend } from '../tests/support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, ids, cmd, NOW } from '../tests/support/fixture.ts';
const db = await PgBackend.create();
try {
  const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  await db.db.query(
    `insert into public.audit(id,branch_id,data) select id,$1,jsonb_build_object('id',id,'eventId',gen_random_uuid(),'by',$2::uuid,'deviceId',$3::uuid,'at','2026-01-01T10:00:00.000Z','receivedAt','2026-01-01T10:00:00.000Z','action','update_order','detail',repeat('Historial de ejemplo. ',12)) from (select gen_random_uuid() id from generate_series(1,10000)) h`,
    [branch, admin.id, admin.deviceId],
  );
  await db.db.query(
    "update public.settings set data=jsonb_set(data,'{v4Enabled}','true') where branch_id=$1",
    [branch],
  );
  const gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
  async function call(path: string, body?: unknown, actor = admin) {
    const start = performance.now();
    const response = await gateway(
      new Request('http://localhost/dexter/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + actor.id,
          'x-branch-id': branch,
          'x-device-id': actor.deviceId,
          'x-device-token': 'test-device-token',
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const raw = await response.text();
    if (response.status !== 200) throw new Error(raw);
    return {
      data: JSON.parse(raw),
      bytes: new TextEncoder().encode(raw).length,
      ms: Math.round(performance.now() - start),
    };
  }
  const full = await call('snapshot');
  const bootstrap = await call('snapshot', { protocol: 6, pendingCommandIds: [], pendingConfigVersions: [] });
  const idle = await call('sync?since=' + bootstrap.data.revision);
  const created = await call(
    'commands',
    {
      commands: [
        cmd(
          'create_order',
          { lines: [{ flavorId: ids.flavor, sizeId: bootstrap.data.state.sizes[0].id, quantity: 1 }] },
          cashier,
          { branchId: branch },
        ),
      ],
    },
    cashier,
  );
  const result = created.data.results[0];
  if (result.status !== 'accepted') throw new Error(JSON.stringify(result));
  const paid = await call(
    'commands',
    { commands: [cmd('pay', { orderId: result.referenceId, deliver: true }, cashier, { branchId: branch })] },
    cashier,
  );
  if (paid.data.results[0].status !== 'accepted') throw new Error(JSON.stringify(paid.data));
  const delta = await call('sync?since=' + bootstrap.data.revision);
  console.log(
    JSON.stringify(
      {
        scope: 'PGlite aislado; JSON UTF-8 sin comprimir, tiempos de consulta local',
        historyRows: 10000,
        full: { bytes: full.bytes, ms: full.ms },
        bootstrap: { bytes: bootstrap.bytes, ms: bootstrap.ms },
        unchanged: { bytes: idle.bytes, ms: idle.ms },
        afterCheckout: { bytes: delta.bytes, ms: delta.ms },
        checkoutReductionPercent: Number((100 * (1 - delta.bytes / full.bytes)).toFixed(2)),
      },
      null,
      2,
    ),
  );
} finally {
  await db.db.close();
}
