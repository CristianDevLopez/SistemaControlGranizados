import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { mergeSnapshot } from '../src/lib/incremental-sync.ts';
import { PgBackend } from './support/backend.ts';
import { PgliteSupabase } from './support/supabase-pglite.ts';
import { admin, cashier, cmd, ids, NOW, support } from './support/fixture.ts';

let db: PgBackend, branch: string, orderId: string;

// Dos procesos sin caché sobre la misma base. El de referencia usa las lecturas anteriores.
async function read(actor: typeof admin, path: string, body?: unknown, reference = false) {
  const client = new PgliteSupabase(db.db);
  const backend = client.backend();
  if (reference) {
    const scope = backend.forBranch.bind(backend);
    backend.forBranch = (key) =>
      Object.assign(scope(key), {
        loadAdminDelta: undefined,
        loadQuote: undefined,
        loadShiftPreview: undefined,
      });
  }
  const gateway = createGateway({ backend, allowedOrigins: [], now: () => new Date(NOW) });
  const response = await gateway(
    new Request('http://localhost/dexter/' + path, {
      method: body ? 'POST' : 'GET',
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
  return { result: { status: response.status, data: await response.json() }, ...client.reads() };
}

beforeAll(async () => {
  db = await PgBackend.create();
  branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  const created = await read(cashier, 'commands', {
    commands: [
      cmd(
        'create_order',
        {
          lines: [{ flavorId: ids.flavor, sizeId: '00000000-0000-4000-8000-000000000016', quantity: 1 }],
        },
        cashier,
        { branchId: branch },
      ),
    ],
  });
  expect(created.result.data.results[0].status).toBe('accepted');
  orderId = created.result.data.results[0].referenceId;
  await db.db.query(
    `insert into public.audit(id,branch_id,data)
     select id,$1,jsonb_build_object('id',id,'eventId',id,'at',$2::text,'detail',repeat('historial',100))
     from (select gen_random_uuid() id from generate_series(1,1000)) h`,
    [branch, NOW],
  );
}, 60000);
afterAll(async () => db?.db.close());

function compare(
  label: string,
  next: Awaited<ReturnType<typeof read>>,
  prior: Awaited<ReturnType<typeof read>>,
) {
  expect(next.result.status).toBe(200);
  expect(next.result).toEqual(prior.result);
  if (process.env.DEXTER_MEASURE) console.log(label, { before: prior.bytes, after: next.bytes });
  expect(prior.names).toContain('dexter_branch_read_state_packed');
  expect(next.names).not.toContain('dexter_branch_read_state');
  expect(next.names).not.toContain('dexter_branch_read_state_packed');
  expect(next.bytes).toBeLessThan(prior.bytes / 10);
}

it('consulta apertura, cierre ciego y recuento sin descargar el historial del local', async () => {
  await db.db.exec('begin');
  try {
    const countId = crypto.randomUUID();
    const priorId = crypto.randomUUID();
    const previousShift = crypto.randomUUID();
    const insert = async (table: string, data: Record<string, unknown>) =>
      db.db.query(`insert into public.${table}(id,branch_id,data) values($1,$2,$3)`, [data.id, branch, data]);
    await insert('counts', { id: countId, at: NOW, cash: 21000, items: { nevera: 1 } });
    await insert('orders', { id: priorId, shiftId: previousShift, status: 'voided' });
    const paymentId = crypto.randomUUID();
    await insert('payments', {
      id: paymentId,
      orderId: priorId,
      shiftId: previousShift,
      amount: 4500,
      method: 'transfer',
      accountId: ids.location,
    });
    await insert('transfers', {
      id: crypto.randomUUID(),
      to: 'cash:' + ids.shift,
      amount: 7000,
      status: 'confirmed',
      confirmedAt: NOW,
    });
    await insert('expenses', {
      id: crypto.randomUUID(),
      shiftId: ids.shift,
      source: 'cash',
      status: 'approved',
      amount: 1000,
      at: NOW,
    });
    await insert('stock', {
      id: crypto.randomUUID(),
      article: 'cup:00000000-0000-4000-8000-000000000016',
      quantity: 30,
      at: NOW,
      reason: 'open_package',
    });
    await db.db.query('update public.orders set data=data || $2::jsonb where id=$1', [
      orderId,
      { paidAt: NOW, status: 'paid', paymentTransferFromId: priorId },
    ]);
    const shift = async (values: object) =>
      db.db.query('update public.shifts set data=data || $2::jsonb where id=$1', [ids.shift, values]);
    const preview = async (path: string, values: object = {}) => {
      const body = { shiftId: ids.shift, ...values };
      const next = await read(cashier, path, body);
      compare(path, next, await read(cashier, path, body, true));
      expect(next.names).toContain('dexter_branch_shift_preview');
      return next.result.data;
    };
    await shift({ blindOpening: { status: 'recount', countIds: [countId] } });
    expect((await preview('opening-preview')).cash).toBe(20000);
    await shift({ blindOpening: null, blindClosing: { status: 'recount', countIds: [countId] } });
    const blind = await preview('closing-preview', { visible: true, blind: true });
    expect(blind.recount.cash).toBe(21000);
    expect(blind.accounts[0].amount).toBe(4500);
    const visible = await preview('closing-preview', { visible: true });
    expect(visible.expectedCash).toBe(26000);
    expect(visible.expectedItems['cup:00000000-0000-4000-8000-000000000016']).toBe(30);
    await insert('payments', {
      id: crypto.randomUUID(),
      orderId: crypto.randomUUID(),
      shiftId: previousShift,
      reversesId: paymentId,
      amount: -4500,
      method: 'transfer',
      accountId: ids.location,
    });
    expect((await preview('closing-preview', { visible: true, blind: true })).accounts[0].amount).toBe(0);
    expect(
      (await read(support, 'closing-preview', { shiftId: ids.shift, visible: true })).result.status,
    ).toBe(403);
    await shift({ cashierId: admin.id, deviceId: admin.deviceId });
    const body = { shiftId: ids.shift };
    compare(
      'cierre admin',
      await read(admin, 'closing-preview', body),
      await read(admin, 'closing-preview', body, true),
    );
  } finally {
    await db.db.exec('rollback');
  }
});

it('limita la vista previa al servidor y conserva la lectura anterior si falta la migración', async () => {
  const schema = 'public.dexter_branch_shift_preview(uuid,uuid,boolean)';
  const roles = await db.db.query(
    `select has_function_privilege('anon',$1,'execute') as anon,
    has_function_privilege('authenticated',$1,'execute') as logged,
    has_function_privilege('service_role',$1,'execute') as server`,
    [schema],
  );
  expect(roles.rows).toEqual([{ anon: false, logged: false, server: true }]);
  const reader = new PgliteSupabase(db.db).backend();
  expect((await reader.forBranch(crypto.randomUUID()).loadShiftPreview!(ids.shift, true)).shifts).toEqual([]);
  // Cada petición de PostgREST tiene su propia transacción. El error de función ausente
  // no debe abortar la lectura de compatibilidad que se hace a continuación.
  await db.db.exec('alter function ' + schema + ' rename to preview_pendiente');
  try {
    const body = { shiftId: ids.shift, visible: true };
    const fallback = await read(cashier, 'closing-preview', body);
    expect(fallback.result.status).toBe(200);
    expect(fallback.result).toEqual((await read(cashier, 'closing-preview', body, true)).result);
    expect(fallback.names).toContain('dexter_branch_read_state_packed');
  } finally {
    await db.db.exec(
      'alter function public.preview_pendiente(uuid,uuid,boolean) rename to dexter_branch_shift_preview',
    );
  }
});

it('sincroniza al admin en frío con cambios y borrados sin descargar el historial', async () => {
  const base = (await read(admin, 'snapshot')).result.data;
  await db.db.query('delete from public.flavors where branch_id=$1 and id=$2', [branch, ids.plain]);
  await db.db.query(
    `update public.flavors set data=data || '{"name":"Nuevo"}',
       revision=(select revision from private.branch_runtime where branch_id=$1)
       where branch_id=$1 and id=$2`,
    [branch, ids.flavor],
  );
  const path = 'sync?since=' + base.revision;
  const result = await read(admin, path);
  compare('sync admin', result, await read(admin, path, undefined, true));
  expect(result.names.filter((name) => name === 'dexter_branch_read_delta')).toHaveLength(1);
  expect(mergeSnapshot(base, result.result.data).state).toEqual(
    (await read(admin, 'snapshot')).result.data.state,
  );
  const staff = await read(support, path);
  expect(staff.result.data.visibleIds).toBeDefined();
  expect(staff.names).toContain('dexter_branch_read_staff_compact');
  const reset = await read(admin, 'sync?since=999999999');
  expect(reset.result.data.delta).toBeUndefined();
  expect(reset.result.data.state.audit.length).toBeGreaterThanOrEqual(1000);
});

it('cotiza el pedido con el catálogo y los códigos indicados, sin consultar toda la caja', async () => {
  const body = { orderId, codes: [] };
  const quote = await read(cashier, 'quote', body);
  compare('cotización', quote, await read(cashier, 'quote', body, true));
  expect(quote.names).toContain('dexter_branch_read_counter');
  expect(quote.result.data.total).toBeGreaterThan(0);
  const invalid = await read(cashier, 'quote', { orderId, codes: ['inexistente'] });
  expect(invalid.result.data.code).toBe('INVALID_COUPON');
  expect((await read(support, 'quote', body)).result.status).toBe(403);
});

it('cotiza un cupón real con espacios y minúsculas, sin canjearlo', async () => {
  const promotionId = crypto.randomUUID(),
    couponId = crypto.randomUUID();
  const endsAt = '2026-11-01T00:00:00.000Z';
  await db.db.query('insert into public.promotions(id,branch_id,data) values($1,$2,$3)', [
    promotionId,
    branch,
    {
      id: promotionId,
      delivery: 'coupon',
      effect: 'free',
      name: 'Cortesía',
      active: true,
      sizeIds: [],
      flavorIds: [],
      alcohol: 'all',
      limitedSchedule: false,
      maxRedemptions: null,
      startsAt: '2026-10-01T00:00:00.000Z',
      endsAt,
    },
  ]);
  await db.db.query('insert into public.coupons(id,branch_id,data) values($1,$2,$3)', [
    couponId,
    branch,
    { id: couponId, code: 'REGALO', promotionId, status: 'issued', expiresAt: endsAt },
  ]);
  const request = { orderId, codes: [' regalo '] };
  const next = await read(cashier, 'quote', request);
  compare('cupón', next, await read(cashier, 'quote', request, true));
  expect(next.result.data.coupons).toEqual([couponId]);
  expect(next.result.data.total).toBe(0);
});

it('mantiene ocultos los valores de un cierre cuyo traslado no está en el delta', async () => {
  const transferId = crypto.randomUUID();
  await db.db.query('insert into public.transfers(id,branch_id,data) values($1,$2,$3)', [
    transferId,
    branch,
    { id: transferId, recipientId: admin.id, amount: 80000, status: 'in_transit' },
  ]);
  const since = await db.forBranch(branch).revision();
  await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
  await db.db.query(
    `update public.shifts set data=data || $3::jsonb,
       revision=(select revision from private.branch_runtime where branch_id=$1)
       where branch_id=$1 and id=$2`,
    [branch, ids.shift, { remittance: 80000, closingFlow: { versions: [{ transferId, sent: 80000 }] } }],
  );
  const path = 'sync?since=' + since;
  const updated = await read(admin, path);
  expect(updated.result).toEqual((await read(admin, path, undefined, true)).result);
  expect(updated.names.filter((name) => name === 'dexter_branch_read_delta')).toHaveLength(1);
  const shift = updated.result.data.changes.shifts[0];
  expect(shift.remittance).toBeUndefined();
  expect(shift.closingFlow.versions[0].sent).toBe(0);
});

it('oculta el borrador ajeno y mantiene el historial completo fuera del delta', async () => {
  const since = await db.forBranch(branch).revision();
  await db.db.exec('begin');
  try {
    await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
    await db.db.query(
      `update public.orders set data=data || $3::jsonb,
         revision=(select revision from private.branch_runtime where branch_id=$1)
         where branch_id=$1 and id=$2`,
      [branch, orderId, { cashHandoff: 'draft', sellerId: support.id }],
    );
    const result = await read(admin, 'sync?since=' + since);
    expect(result.result.data.changes.orders).toEqual([]);
    const client = new PgliteSupabase(db.db);
    const reader = client.backend().forBranch(branch);
    const delta = await reader.loadAdminDelta!(since, since + 1);
    expect(delta?.state.orders[0].id).toBe(orderId);
    expect(delta?.state.audit).toHaveLength(0);
    expect((await reader.load()).state.audit.length).toBeGreaterThanOrEqual(1000);
    expect(client.reads().names).toContain('dexter_branch_read_state_packed');
  } finally {
    await db.db.exec('rollback');
  }
});

it('una corrección con crédito conserva el contexto del pago anterior', async () => {
  await db.db.exec('begin');
  try {
    await db.db.query(
      `update public.orders set data=data || '{"paymentCredit":1000}' where branch_id=$1 and id=$2`,
      [branch, orderId],
    );
    const request = { orderId, codes: [] };
    const next = await read(cashier, 'quote', request);
    expect(next.result).toEqual((await read(cashier, 'quote', request, true)).result);
    expect(next.names).toContain('dexter_branch_read_state_packed');
  } finally {
    await db.db.exec('rollback');
  }
});
