import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, ids, other, cmd } from './support/fixture.ts';
import { applyCommand } from '../src/domain/engine.ts';
import { createGateway } from '../src/server/gateway.ts';
import { telegramTick } from '../src/server/telegram.ts';
import type { Actor, CommandType } from '../src/domain/types.ts';
const migration = '20261201202108_dexter_v62_operating_day.sql';
let db: PgBackend, store: PgBackend, branch: string;
const nightOrder = crypto.randomUUID(),
  dayOrder = crypto.randomUUID(),
  dayShift = crypto.randomUUID(),
  countId = crypto.randomUUID();
let originalOrder: any, originalStock: unknown, originalPayments: any;
beforeAll(async () => {
  db = await PgBackend.create({ beforeMigration: migration });
  branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  store = db.forBranch(branch);
  await db.db.query('update public.shifts set data=data||$1 where id=$2', [
    { requestedAt: '2026-11-30T20:00:00Z', openedAt: '2026-11-30T20:00:00Z' },
    ids.shift,
  ]);
  await db.db.query('update public.settings set data=data||$1', [
    {
      v4Enabled: true,
      v4: {
        telegram: {
          enabled: true,
          dailyTime: '22:00',
          groups: [{ id: 'admins', name: 'Admins', chatId: '-1' }],
          rules: {
            resumen: { enabled: true, groupId: 'admins' },
            turno_vencido: { enabled: true, groupId: 'admins' },
          },
        },
      },
    },
  ]);
  const shift = (await db.load()).state.shifts[0];
  await db.db.query('insert into public.shifts(id,branch_id,data)values($1,$2,$3)', [
    dayShift,
    branch,
    {
      ...shift,
      id: dayShift,
      status: 'closed',
      requestedAt: '2026-12-01T12:00:00Z',
      openedAt: '2026-12-01T12:00:00Z',
      closedAt: '2026-12-01T18:00:00Z',
    },
  ]);
  for (const [id, shiftId, at, total] of [
    [nightOrder, ids.shift, '2026-12-01T07:00:00Z', 14000],
    [dayOrder, dayShift, '2026-12-01T15:00:00Z', 28000],
  ] as const) {
    const order = {
      id,
      shiftId,
      number: id.slice(0, 8),
      sellerId: cashier.id,
      createdAt: at,
      paidAt: at,
      origin: 'app',
      status: 'paid',
      version: 1,
      total,
      lines: [],
      tastings: id === nightOrder ? [{ id: crypto.randomUUID(), flavorId: ids.flavor, at }] : [],
    };
    await db.db.query('insert into public.orders(id,branch_id,data)values($1,$2,$3)', [id, branch, order]);
    const p = crypto.randomUUID();
    await db.db.query('insert into public.payments(id,branch_id,data)values($1,$2,$3)', [
      p,
      branch,
      {
        id: p,
        shiftId,
        orderId: id,
        cashierId: cashier.id,
        amount: total,
        type: 'cash',
        at,
        eventId: crypto.randomUUID(),
      },
    ]);
    if (id === nightOrder) originalOrder = order;
  }
  await db.db.query('insert into public.counts(id,branch_id,data)values($1,$2,$3)', [
    countId,
    branch,
    {
      id: countId,
      shiftId: ids.shift,
      kind: 'closing',
      by: cashier.id,
      at: '2026-12-01T11:30:00Z',
      items: {},
      notes: 'Original',
    },
  ]);
  for (const source of ['cash', 'treasury']) {
    const id = crypto.randomUUID();
    await db.db.query('insert into public.expenses(id,branch_id,data)values($1,$2,$3)', [
      id,
      branch,
      {
        id,
        shiftId: ids.shift,
        source,
        by: admin.id,
        at: '2026-12-01T13:00:00Z',
        category: 'Otros',
        amount: 1000,
        status: 'approved',
        notes: 'Prueba',
        supplier: 'Prueba',
      },
    ]);
  }
  originalStock = (await db.load()).state.stock;
  originalPayments = (await db.load()).state.payments;
  await db.db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
}, 60000);
afterAll(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await db?.db.close();
});
function stripDates(x: any): any {
  if (Array.isArray(x)) return x.map(stripDates);
  if (x && typeof x === 'object')
    return Object.fromEntries(
      Object.entries(x)
        .filter(([k]) => !['businessDate', 'operationalCutoffMinutes', 'operationalExpiresAt'].includes(k))
        .map(([k, v]) => [k, stripDates(v)]),
    );
  return x;
}
test('la migración respalda y agrega fechas sin modificar timestamps, dinero ni inventario', async () => {
  const state = (await db.load()).state;
  expect(state.shifts.find((s) => s.id === ids.shift)).toMatchObject({
    businessDate: '2026-11-30',
    operationalCutoffMinutes: 360,
  });
  const order = state.orders.find((o) => o.id === nightOrder)!;
  expect(stripDates(order)).toEqual(originalOrder);
  expect(order.businessDate).toBe('2026-11-30');
  expect(order.tastings[0].businessDate).toBe('2026-11-30');
  expect(state.orders.find((o) => o.id === dayOrder)?.businessDate).toBe('2026-12-01');
  expect(stripDates(state.payments)).toEqual(originalPayments);
  expect(state.stock).toEqual(originalStock);
  expect(state.counts.find((c) => c.id === countId)?.businessDate).toBe('2026-11-30');
  expect(state.expenses.find((e) => e.source === 'cash')?.businessDate).toBe('2026-11-30');
  expect(state.expenses.find((e) => e.source === 'treasury')?.businessDate).toBe('2026-12-01');
  expect(state.settings[0].v4?.telegram).toMatchObject({ dailyTime: '06:00', summaryFollowsCutoff: true });
  const backup = await db.db.query<any>(
    "select data from private.v62_business_date_backup where collection='orders' and id=$1",
    [nightOrder],
  );
  expect(backup.rows[0].data).toEqual(originalOrder);
});
test('Telegram resume el día anterior completo a las seis y deduplica el aviso de turno vencido', async () => {
  expect((await store.security('telegram_context', { at: '2026-12-01T10:59:00Z' })).summary).toBe(false);
  const context = await store.security('telegram_context', { at: '2026-12-01T11:00:00Z' });
  expect(context.summaryDay).toBe('2026-11-30');
  expect(context.summary).toBe(true);
  expect(context.state.orders.map((o: any) => o.id)).toEqual([nightOrder]);
  expect(context.overdueShifts).toEqual([{ id: ids.shift, businessDate: '2026-11-30' }]);
  const messages: string[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T11:00:00Z'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.text) messages.push(body.text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
  });
  vi.spyOn(db, 'forBranch').mockReturnValue(store);
  const security = store.security.bind(store);
  vi.spyOn(store, 'security').mockImplementation((action, payload) =>
    action === 'telegram_slot' ? Promise.resolve({ allowed: true }) : security(action, payload),
  );
  try {
    await telegramTick(db, { TELEGRAM_BOT_TOKEN: 'test-token' }, 'http://localhost');
    expect(messages.find((m) => m.includes('Resumen del día operativo'))).toContain('Ventas $14000');
    expect(messages.find((m) => m.includes('Resumen del día operativo'))).toContain(
      'El turno sigue abierto: resumen parcial',
    );
    expect(messages.filter((m) => m.includes('El turno del 2026-11-30 sigue abierto.'))).toHaveLength(1);
    expect(
      messages.filter((m) => m.includes('Resumen del día operativo') || m.includes('El turno del')),
    ).not.toContain(cashier.name);
    const sent = messages.length;
    await telegramTick(db, { TELEGRAM_BOT_TOKEN: 'test-token' }, 'http://localhost');
    expect(messages).toHaveLength(sent);
    await db.db.query('update public.shifts set data=data||$1 where id=$2', [
      { status: 'provisional', closedAt: '2026-12-01T10:59:00Z' },
      ids.shift,
    ]);
    await db.db.query('delete from private.telegram_once where dedup_key=$1', ['turno-vencido:' + ids.shift]);
    expect((await store.security('telegram_context', { at: '2026-12-01T11:00:00Z' })).overdueShifts).toEqual(
      [],
    );
  } finally {
    await db.db.query("update public.shifts set data=(data-'closedAt')||$1 where id=$2", [
      { status: 'open' },
      ids.shift,
    ]);
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
async function execute(actor: Actor, type: CommandType, payload: Record<string, unknown>, at: string) {
  const loaded = await db.load();
  const command = cmd(type, payload, actor, {
    branchId: branch,
    at,
    configVersion: loaded.state.settings[0].version,
  });
  const gateway = createGateway({
    backend: db,
    allowedOrigins: [],
    now: () => new Date('2026-12-01T11:10:00Z'),
  });
  const response = await gateway(
    new Request('http://localhost/dexter/commands', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + actor.id,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
        'x-branch-id': branch,
      },
      body: JSON.stringify({ commands: [command] }),
    }),
  );
  return { command, result: (await response.json()).results[0] };
}
test('una cola antigua conserva como conflicto el pedido posterior al corte, y acepta el pendiente anterior', async () => {
  const lines = [{ flavorId: ids.flavor, sizeId: '00000000-0000-4000-8000-000000000016', quantity: 1 }];
  const late = await execute(cashier, 'create_order', { lines, offline: true }, '2026-12-01T11:01:00Z');
  expect(late.result).toMatchObject({ status: 'conflict', code: 'SHIFT_EXPIRED', syncReview: true });
  expect(late.result.finalRejection).not.toBe(true);
  let state = (await db.load()).state;
  expect(state.requests.some((r) => r.type === 'sync' && JSON.stringify(r).includes(late.command.id))).toBe(
    true,
  );
  const earlier = await execute(cashier, 'create_order', { lines, offline: true }, '2026-12-01T10:50:00Z');
  expect(earlier.result.status, JSON.stringify(earlier.result)).toBe('accepted');
  const paid = await execute(
    cashier,
    'pay',
    { orderId: earlier.result.referenceId, deliver: true },
    '2026-12-01T11:05:00Z',
  );
  expect(paid.result.status, JSON.stringify(paid.result)).toBe('accepted');
  state = (await db.load()).state;
  expect(state.orders.find((o) => o.id === earlier.result.referenceId)?.businessDate).toBe('2026-11-30');
});
test('PostgreSQL impide mover el día operativo y cambiar el corte directamente', async () => {
  const loaded = await db.load();
  const command = cmd('configure', { businessName: loaded.state.settings[0].businessName }, admin, {
    branchId: branch,
    at: '2026-12-01T11:10:00Z',
    configVersion: loaded.state.settings[0].version,
  });
  const calculated = applyCommand(loaded.state, command, admin, command.at),
    forged = structuredClone(calculated.state);
  forged.shifts.find((s) => s.id === ids.shift)!.businessDate = '2026-12-01';
  await expect(db.commit(loaded.revision, command, forged, calculated.result)).rejects.toThrow(
    /fecha operativa/,
  );
  const cutoff = structuredClone(calculated.state);
  cutoff.settings[0].operatingCutoffs = [
    { id: command.id, minutes: 420, effectiveDate: '2026-12-02', approvedAt: command.at, by: admin.id },
  ];
  await expect(db.commit(loaded.revision, command, cutoff, calculated.result)).rejects.toThrow(
    /aprobación independiente/,
  );
  const changedExpiry = structuredClone(calculated.state);
  changedExpiry.shifts.find((s) => s.id === ids.shift)!.operationalExpiresAt = '2026-12-01T12:00:00Z';
  await expect(db.commit(loaded.revision, command, changedExpiry, calculated.result)).rejects.toThrow(
    /fecha operativa/,
  );
  const equivalent = structuredClone(calculated.state);
  const expiringShift = equivalent.shifts.find((s) => s.id === ids.shift)!;
  expiringShift.operationalExpiresAt = new Date(expiringShift.operationalExpiresAt!).toISOString();
  await db.commit(loaded.revision, command, equivalent, calculated.result);
  const proposed = await execute(
    admin,
    'configure',
    { operatingCutoff: '07:00', operatingCutoffFrom: '2026-12-02' },
    '2026-12-01T11:10:00Z',
  );
  expect(proposed.result.approvalPending).toBe(true);
  const approved = await execute(
    other,
    'resolve_change',
    { requestId: proposed.result.referenceId, approve: true },
    '2026-12-01T11:10:00Z',
  );
  expect(approved.result.status, JSON.stringify(approved.result)).toBe('accepted');
  expect((await db.load()).state.shifts.find((s) => s.id === ids.shift)?.businessDate).toBe('2026-11-30');
});
