import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { COLLECTIONS, type Snapshot } from '../src/domain/types.ts';
import {
  ADMIN_BASE_KEY,
  ADMIN_BASE_TTL_MS,
  readAdminBase,
  saveAdminBase,
  startFromAdminBase,
  type AdminBase,
} from '../src/lib/admin-base.ts';
import { DexterDB } from '../src/lib/db.ts';
import { createGateway } from '../src/server/gateway.ts';
import { PgBackend } from './support/backend.ts';
import { PgliteSupabase } from './support/supabase-pglite.ts';
import { admin, cashier, fixture, ids, NOW } from './support/fixture.ts';

const at = Date.parse(NOW);
const branchId = crypto.randomUUID();
const sample = (actor: object = {}) =>
  ({
    state: { ...fixture(), ownTurnSummary: [] },
    actor: { ...admin, branchId, superAdmin: true, ...actor },
    access: { developer: true },
    profiles: [{ id: cashier.id, name: 'Persona', role: 'encargado', active: true }],
    devices: [{ id: crypto.randomUUID(), name: 'Equipo', active: true, primary: false }],
    revision: 7,
    serverAt: NOW,
  }) as unknown as Snapshot;

describe('copia guardada en el navegador', () => {
  let store: DexterDB;
  beforeEach(() => {
    store = new DexterDB(`admin-base-${crypto.randomUUID()}`);
  });
  afterEach(async () => store.delete());
  const raw = async () => (await store.meta.get(ADMIN_BASE_KEY))?.value as AdminBase | undefined;

  it('guarda solo los registros, sin perfiles, equipos, accesos ni privilegios', async () => {
    expect(await saveAdminBase(sample(), at, store)).toBe(true);
    const saved = (await raw())!;
    expect(Object.keys(saved).sort()).toEqual(['branchId', 'build', 'fullAt', 'revision', 'state', 'userId']);
    expect(Object.keys(saved.state).sort()).toEqual([...COLLECTIONS].sort());
    expect(await readAdminBase(admin.id, at + 1000, store)).toEqual(saved);
  });

  it('no la guarda para empleados, sesiones de caja ni navegadores registrados como caja', async () => {
    expect(await saveAdminBase(sample({ role: 'encargado' }), at, store)).toBe(false);
    expect(await saveAdminBase(sample({ registerAuthorizedBy: admin.id }), at, store)).toBe(false);
    expect(await raw()).toBeUndefined();
    await saveAdminBase(sample(), at, store);
    await store.meta.put({ key: 'local-register', value: { id: 'caja' } });
    expect(await saveAdminBase(sample(), at, store)).toBe(false);
    expect(await raw()).toBeUndefined();
  });

  it.each([
    ['vencida', admin.id, at + ADMIN_BASE_TTL_MS, {}],
    ['con el reloj atrasado', admin.id, at - 1, {}],
    ['de otra persona', cashier.id, at + 1, {}],
    ['sin sesión', undefined, at + 1, {}],
    ['de otra versión de la app', admin.id, at + 1, { build: 'anterior' }],
  ])('borra una copia %s', async (_label, user, now, change) => {
    await saveAdminBase(sample(), at, store);
    await store.meta.put({ key: ADMIN_BASE_KEY, value: { ...(await raw())!, ...change } });
    expect(await readAdminBase(user, now, store)).toBeUndefined();
    expect(await raw()).toBeUndefined();
  });
});

describe('primera consulta', () => {
  const base = { userId: admin.id, branchId, build: '', fullAt: at, revision: 7, state: fixture() };
  it('sin copia descarga todo', async () => {
    const changes = vi.fn(),
      all = vi.fn(async () => sample());
    await startFromAdminBase(undefined, changes, all, async () => {});
    expect(changes).not.toHaveBeenCalled();
    expect(all).toHaveBeenCalledOnce();
  });
  it('descarta la copia y descarga todo si cambió el rol', async () => {
    const discard = vi.fn(async () => {}),
      all = vi.fn(async () => sample({ role: 'encargado' }));
    const { state: _state, ...rest } = sample({ role: 'encargado' });
    const started = await startFromAdminBase(
      base,
      async () => ({ ...rest, delta: true, changes: {}, projections: {}, revision: 8 }) as never,
      all,
      discard,
    );
    expect(discard).toHaveBeenCalledOnce();
    expect(all).toHaveBeenCalledOnce();
    expect(started.fullAt).toBeUndefined();
  });
  it.each([
    [403, 1],
    [401, 1],
    [500, 0],
    [0, 0],
  ])('ante un error %i la borra %i veces y no descarga todo', async (status, times) => {
    const discard = vi.fn(async () => {}),
      all = vi.fn();
    const error = Object.assign(new Error('fallo'), { status });
    await expect(startFromAdminBase(base, () => Promise.reject(error), all, discard)).rejects.toBe(error);
    expect(discard).toHaveBeenCalledTimes(times);
    expect(all).not.toHaveBeenCalled();
  });
});

describe('contra el servidor', () => {
  let db: PgBackend, branch: string;
  beforeAll(async () => {
    db = await PgBackend.create();
    branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  }, 60000);
  afterAll(async () => db?.db.close());

  // Cada consulta usa un proceso sin caché, como una función recién iniciada.
  async function request(path: string, body?: unknown) {
    const client = new PgliteSupabase(db.db);
    const gateway = createGateway({
      backend: client.backend(),
      allowedOrigins: [],
      now: () => new Date(NOW),
    });
    const response = await gateway(
      new Request('http://localhost/dexter/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: 'Bearer ' + client.token(admin.id),
          'x-branch-id': branch,
          'x-device-id': admin.deviceId,
          'x-device-token': 'test-device-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    return { data: await response.json(), names: client.reads().names };
  }
  const full = () => request('snapshot', { protocol: 6, pendingCommandIds: [], pendingConfigVersions: [] });
  // El orden de una fila editada cambia en una descarga completa; el contenido debe ser el mismo.
  const sorted = (value: Snapshot) => ({
    ...value,
    state: Object.fromEntries(
      Object.entries(value.state).map(([key, rows]) => [
        key,
        (COLLECTIONS as readonly string[]).includes(key)
          ? [...(rows as { id: string }[])].sort((a, b) => a.id.localeCompare(b.id))
          : rows,
      ]),
    ),
  });
  async function open(first: Snapshot) {
    const names: string[] = [];
    const all = vi.fn();
    const started = await startFromAdminBase(
      {
        userId: admin.id,
        branchId: branch,
        build: '',
        fullAt: at,
        revision: first.revision,
        state: first.state,
      },
      async (since) => {
        const response = await request('sync?since=' + since);
        names.push(...response.names);
        return response.data;
      },
      all,
      async () => {},
    );
    expect(all).not.toHaveBeenCalled();
    expect(names).not.toContain('dexter_branch_read_state');
    expect(started.fullAt).toBe(at);
    return started.result as Snapshot;
  }

  it('reabrir sin cambios da lo mismo que la descarga completa, sin leer el historial', async () => {
    await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
    const first = await full();
    expect(first.names).toContain('dexter_branch_read_state');
    expect(sorted(await open(first.data))).toEqual(sorted(first.data));
  });

  it('reabrir con altas, ediciones y borrados da lo mismo que la descarga completa', async () => {
    const first = (await full()).data;
    await db.db.query('delete from public.flavors where branch_id=$1 and id=$2', [branch, ids.plain]);
    await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
    const revision = '(select revision from private.branch_runtime where branch_id=$1)';
    await db.db.query(
      `update public.flavors set data=data || '{"name":"Nuevo"}',revision=${revision} where branch_id=$1 and id=$2`,
      [branch, ids.flavor],
    );
    const expense = crypto.randomUUID();
    await db.db.query(
      `insert into public.expenses(id,branch_id,data,revision) values($2,$1,$3,${revision})`,
      [branch, expense, { id: expense, shiftId: ids.shift, status: 'approved', amount: 900, at: NOW }],
    );
    await db.db.query("update public.profiles set name='Nombre actual' where id=$1", [cashier.id]);
    const opened = await open(first);
    expect(opened.state.flavors.map((item) => item.id)).not.toContain(ids.plain);
    expect(opened.state.expenses.map((item) => item.id)).toContain(expense);
    expect(opened.profiles.find((item) => item.id === cashier.id)?.name).toBe('Nombre actual');
    expect(sorted(opened)).toEqual(sorted((await full()).data));
  });
});
