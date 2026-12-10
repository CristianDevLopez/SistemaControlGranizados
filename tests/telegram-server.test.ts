import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { inventoryForecast } from '../src/domain/candy-forecast.ts';
import { initialState } from '../src/domain/initial.ts';
import { stockBalances } from '../src/domain/engine.ts';
import { dispatchNotifications, telegramTick } from '../src/server/telegram.ts';
import { PgBackend } from './support/backend.ts';
import { admin, NOW } from './support/fixture.ts';
let root: PgBackend, store: PgBackend, branch: string;
beforeAll(async () => {
  root = await PgBackend.create();
  branch = (await root.platform(admin.id, 'access')).legacyBranchId;
  store = root.forBranch(branch);
}, 60000);
afterAll(async () => {
  await root?.db.close();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await root.db.exec('delete from public.notifications;delete from private.notification_dispatch;');
  await root.db.exec('delete from private.telegram_once;delete from private.telegram_forecast_cache;');
});
async function seed() {
  const id = crypto.randomUUID();
  await root.db.query('insert into public.notifications(id,branch_id,data)values($1,$2,$3)', [
    id,
    branch,
    { id, at: NOW, text: 'Prueba', channel: 'mermas', type: 'cierre', status: 'pending', attempts: 0 },
  ]);
  return id;
}
it('se detiene al quinto fallo y el reintento manual abre un ciclo nuevo', async () => {
  const id = await seed();
  for (let n = 1; n <= 5; n++) {
    const notices = await store.security('notifications_claim');
    expect(notices).toHaveLength(1);
    expect(notices[0].attempts).toBe(n);
    await store.security('notification_finish', { id, ok: false, error: 'Fallo temporal' });
    const rows = await root.db.query<any>(
      'select status,lease_until>now() as waits from private.notification_dispatch where id=$1',
      [id],
    );
    expect(rows.rows[0]).toMatchObject({ status: n === 5 ? 'failed' : 'pending', waits: true });
    await root.db.query(
      "update private.notification_dispatch set lease_until=now()-interval '1 second' where id=$1",
      [id],
    );
  }
  expect(await store.security('notifications_claim')).toEqual([]);
  await store.security('notification_retry', { id });
  expect((await store.security('notifications_claim'))[0]).toMatchObject({ id, attempts: 1 });
});
it('conserva message_id y bloquea dos despachadores concurrentes', async () => {
  const id = await seed();
  const [a, b] = await Promise.all([
    store.security('notifications_claim'),
    store.security('notifications_claim'),
  ]);
  expect(a.length + b.length).toBe(1);
  await store.security('notification_finish', { id, ok: true, messageId: 12345, chatId: '-123' });
  expect((await store.security('notification_status'))[0]).toMatchObject({
    id,
    status: 'sent',
    messageId: 12345,
    chatId: '-123',
  });
  expect(await store.security('notifications_claim')).toEqual([]);
});
it('la preparación periódica deduplica el resumen y deja las pérdidas en historial', async () => {
  const id = crypto.randomUUID(),
    notice = { id, key: 'resumen:2026-11-28', type: 'resumen', at: NOW, text: 'Resumen' };
  await store.security('telegram_prepare', { notices: [notice] });
  await store.security('telegram_prepare', { notices: [{ ...notice, id: crypto.randomUUID() }] });
  expect((await root.db.query<any>('select count(*)::int as n from public.notifications')).rows[0].n).toBe(1);
});
it('la resolución conserva el mensaje y su respuesta para evitar reenviarlos', async () => {
  const id = await seed();
  await store.security('notifications_claim');
  await store.security('notification_finish', { id, ok: true, messageId: 7, chatId: '-123' });
  await root.db.query('update public.notifications set data=data||$2 where id=$1', [
    id,
    { resolved: { by: 'Admin', at: NOW } },
  ]);
  expect((await store.security('telegram_resolutions'))[0]).toMatchObject({
    id,
    messageId: 7,
    chatId: '-123',
  });
  await store.security('telegram_resolution_finish', { id, ok: true, replyId: 8 });
  expect(await store.security('telegram_resolutions')).toEqual([]);
});

it('A-36 los avisos, ediciones y respuestas de Telegram omiten nombres y menciones', async () => {
  const id = crypto.randomUUID();
  const received = {
    id,
    at: NOW,
    channel: 'mermas',
    type: 'recepcion_resuelta',
    text: 'Recepción revisada por Persona Ficticia @cuenta_ficticia',
  };
  const closing = {
    ...received,
    id: crypto.randomUUID(),
    type: 'cierre',
    text: 'Cierre enviado · Persona Ficticia · con diferencias.',
  };
  const calls: { method: string; text: string }[] = [];
  vi.spyOn(store, 'security').mockImplementation(async (action) => {
    if (action === 'telegram_settings')
      return {
        v4Enabled: true,
        v4: {
          telegram: { enabled: true, groups: [{ id: 'admins', chatId: '-123' }], rules: {} },
        },
      };
    if (action === 'notifications_claim') return [received, closing];
    if (action === 'telegram_resolutions')
      return [
        {
          ...received,
          chatId: '-123',
          messageId: 10,
          resolved: { by: 'Persona Ficticia', at: NOW },
        },
      ];
    return { allowed: true };
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    calls.push({ method: String(input).split('/').at(-1)!, text: JSON.parse(String(init?.body)).text });
    return Response.json({ ok: true, result: { message_id: 20 } });
  });
  await dispatchNotifications(store, { TELEGRAM_BOT_TOKEN: 'token-ficticio' }, 'https://test.invalid');
  expect(calls.map((call) => call.method)).toEqual([
    'sendMessage',
    'sendMessage',
    'editMessageText',
    'sendMessage',
  ]);
  expect(calls.map((call) => call.text).join(' ')).not.toMatch(/Persona Ficticia|@cuenta_ficticia/);
  expect(calls[0].text).toContain('Recepción revisada');
  expect(calls[1].text).toContain('Cierre enviado · con diferencias.');
});

it('cada nueva resolución tiene cinco intentos como máximo', async () => {
  const id = await seed();
  await store.security('notifications_claim');
  await store.security('notification_finish', { id, ok: true, messageId: 9, chatId: '-123' });
  for (const eventId of ['version-1', 'version-2']) {
    await root.db.query('update public.notifications set data=data||$2 where id=$1', [
      id,
      { resolved: { by: 'Admin', at: NOW, eventId } },
    ]);
    for (let n = 1; n <= 5; n++) {
      expect(await store.security('telegram_resolutions')).toHaveLength(1);
      await store.security('telegram_resolution_finish', { id, ok: false, error: 'Temporal' });
      await root.db.query('update private.notification_dispatch set lease_until=null where id=$1', [id]);
    }
    expect(await store.security('telegram_resolutions')).toEqual([]);
  }
});

it('un minuto sin novedades conserva la revisión y nunca carga el historial', async () => {
  await root.db.exec(`update public.settings set data=data||'{"v4Enabled":true}'::jsonb`);
  const before = await store.revision();
  const load = vi.spyOn(PgBackend.prototype, 'load').mockRejectedValue(new Error('Historial prohibido'));
  await telegramTick(root, {}, 'https://test.invalid');
  const after = await store.revision();
  await telegramTick(root, {}, 'https://test.invalid');
  expect(await store.revision()).toBe(after);
  expect(after).toBeGreaterThanOrEqual(before);
  expect(load).not.toHaveBeenCalled();
  await dispatchNotifications(store, {}, 'https://test.invalid');
  expect(load).not.toHaveBeenCalled();
});

it('el pronóstico agregado coincide con el historial, se reutiliza y detecta cambios', async () => {
  const full = (await store.load()).state;
  const context = await store.security('telegram_context', { at: NOW });
  const bounded = { ...initialState(), ...context.state };
  expect(inventoryForecast(bounded, NOW, context.forecast)).toEqual(inventoryForecast(full, NOW));
  await store.security('telegram_prepare', { notices: [], forecastKey: context.forecastKey });
  expect((await store.security('telegram_context', { at: NOW })).forecast).toBeNull();
  await root.db.exec(`update public.settings set data=jsonb_set(data,'{cashLimit}','123456')`);
  expect((await store.security('telegram_context', { at: NOW })).forecast).not.toBeNull();
  expect((await store.security('telegram_context', { at: '2026-10-24T16:00:00Z' })).forecast).not.toBeNull();
});

it('el resumen se calcula una vez por día y la preparación vacía conserva la revisión', async () => {
  const at = '2026-10-23T23:30:00-05:00';
  expect((await store.security('telegram_context', { at })).summary).toBe(true);
  const id = crypto.randomUUID();
  await store.security('telegram_prepare', {
    notices: [{ id, key: 'resumen-operativo:2026-10-22', type: 'resumen', at, text: 'Resumen' }],
  });
  expect((await store.security('telegram_context', { at })).summary).toBe(false);
  const revision = await store.revision();
  await store.security('telegram_prepare', { notices: [] });
  expect(await store.revision()).toBe(revision);
});

it('el agregado conserva el saldo del arqueo base y el consumo diario por artículo', async () => {
  const countId = crypto.randomUUID();
  const article = 'supply:pitillo-cuchara';
  await root.db.query('insert into public.counts(id,branch_id,data) values($1,$2,$3)', [
    countId,
    branch,
    { id: countId, items: { [article]: 100 } },
  ]);
  await root.db.query(`update public.settings set data=data||$1`, [
    { rehearsalBaseline: { at: NOW, countId } },
  ]);
  for (const [at, quantity, reason, referenceId] of [
    ['2026-10-22T12:00:00Z', 50, 'delivery', ''],
    [NOW, 100, 'audit_adjustment', countId],
    ['2026-10-23T18:00:00Z', -5, 'open_supply', ''],
    ['2026-10-23T19:00:00Z', -7, 'open_supply', ''],
  ] as const) {
    const id = crypto.randomUUID();
    await root.db.query('insert into public.stock(id,branch_id,data) values($1,$2,$3)', [
      id,
      branch,
      { id, article, at, quantity, reason, referenceId },
    ]);
  }
  const at = '2026-10-24T16:00:00Z';
  const full = (await store.load()).state;
  const context = await store.security('telegram_context', { at });
  expect(context.forecast.balances[article]).toBe(88);
  expect(inventoryForecast({ ...initialState(), ...context.state }, at, context.forecast)).toEqual(
    inventoryForecast(full, at),
  );
});

it('A-05 y A-14 el saldo agregado conserva los cortes de recepción y de insumos', async () => {
  const countId = crypto.randomUUID();
  const pack = 'package:' + (await store.load()).state.sizes[0].id;
  const supply = 'supply:bolsa-t25';
  const after = '2026-10-24T16:00:00.000Z';
  await root.db.query('insert into public.counts(id,branch_id,data) values($1,$2,$3)', [
    countId,
    branch,
    { id: countId, at: NOW, global: true, stockEventIds: [], items: { [pack]: 6, [supply]: 4 } },
  ]);
  await root.db.query('update public.settings set data=data||$1', [
    { rehearsalBaseline: { at: NOW, countId } },
  ]);
  for (const [article, quantity, reason, at] of [
    [pack, 2, 'receipt', '2026-10-22T12:00:00.000Z'],
    [pack, -2, 'purchase_count_compensation', NOW],
    [supply, 36, 'supply_count_resolution', '2026-10-22T12:00:00.000Z'],
    [supply, -36, 'supply_count_resolution_offset', NOW],
  ] as const) {
    const id = crypto.randomUUID();
    await root.db.query('insert into public.stock(id,branch_id,data) values($1,$2,$3)', [
      id,
      branch,
      { id, eventId: id, article, quantity, reason, at, recordedAt: after },
    ]);
  }
  const current = stockBalances((await store.load()).state);
  const aggregate = (await store.security('telegram_context', { at: after })).forecast;
  expect(current).toMatchObject({ [pack]: 6, [supply]: 4 });
  expect(aggregate.balances).toMatchObject({ [pack]: current[pack], [supply]: current[supply] });
});

it('la merma vencida cambia una sola vez y avisa a las cajas mediante la revisión', async () => {
  const id = crypto.randomUUID();
  await root.db.query('insert into public.requests(id,branch_id,data) values($1,$2,$3)', [
    id,
    branch,
    { id, type: 'damage', at: '2020-01-01T00:00:00Z', merma: { state: 'open', history: [] } },
  ]);
  const revision = await store.revision();
  await store.security('telegram_prepare', { notices: [] });
  expect(await store.revision()).toBe(revision + 1);
  const row = (await root.db.query<any>('select data from public.requests where id=$1', [id])).rows[0].data;
  expect(row.merma.state).toBe('lost');
  expect(row.merma.history).toHaveLength(1);
  await store.security('telegram_prepare', { notices: [] });
  expect(await store.revision()).toBe(revision + 1);
});

it('apagar Telegram excluye el local del programador y evita reclamar avisos o cargar contexto', async () => {
  const id = await seed();
  const original = await store.security('telegram_settings');
  await root.db.exec(
    `create schema if not exists cron;
     create table if not exists cron.job(jobid bigint primary key,jobname text unique,active boolean);
     insert into cron.job values(1,'dexter-v4-minute',true) on conflict(jobid) do update set active=true;
     create function cron.alter_job(job_id bigint, active boolean) returns void language sql security definer set search_path='' as
       'update cron.job set active=$2 where jobid=$1';
     create role telegram_scheduler_owner bypassrls;
     grant usage on schema cron,public,private to telegram_scheduler_owner;
     grant select on cron.job,public.settings to telegram_scheduler_owner;
     grant execute on function cron.alter_job(bigint,boolean) to telegram_scheduler_owner;
     alter function private.dexter_telegram_scheduler_switch() owner to telegram_scheduler_owner;`,
  );
  await root.db.exec('set role telegram_scheduler_owner');
  await expect(root.db.exec('update cron.job set active=false')).rejects.toThrow(/permission denied/);
  await root.db.exec('reset role');
  await root.db.query('update public.settings set data=data||$1 where branch_id=$2', [
    { v4Enabled: true, v4: { ...original.v4, telegram: { ...original.v4?.telegram, enabled: false } } },
    branch,
  ]);
  const security = vi.spyOn(PgBackend.prototype, 'security');
  await telegramTick(root, {}, 'https://test.invalid');
  await dispatchNotifications(store, {}, 'https://test.invalid');
  expect(
    security.mock.calls.some(([action]) => action === 'telegram_context' || action === 'notifications_claim'),
  ).toBe(false);
  expect(await store.security('notifications_claim')).toEqual([]);
  expect(
    (await root.db.query<any>("select active from cron.job where jobname='dexter-v4-minute'")).rows[0].active,
  ).toBe(false);
  await store.security('notification_retry', { id });
  expect(
    (await root.db.query<any>('select count(*)::int as n from private.notification_dispatch')).rows[0].n,
  ).toBe(0);
  await root.db.query('update public.settings set data=$1 where branch_id=$2', [
    {
      ...original,
      v4Enabled: true,
      v4: { ...original.v4, telegram: { ...original.v4?.telegram, enabled: true } },
    },
    branch,
  ]);
  expect(
    (await root.db.query<any>("select active from cron.job where jobname='dexter-v4-minute'")).rows[0].active,
  ).toBe(true);
});
