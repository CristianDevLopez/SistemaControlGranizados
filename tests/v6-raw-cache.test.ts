import { describe, expect, it, vi } from 'vitest';
import { initialState } from '../src/domain/initial.ts';
import { SupabaseBackend } from '../src/server/backend.ts';
import { COLLECTIONS, type State } from '../src/domain/types.ts';
import { RAW_CACHE_FULL_TTL_MS, RAW_CACHE_TTL_MS } from '../src/server/raw-cache.ts';

const branchState = (name: string): State => ({
  ...initialState(),
  flavors: [{ id: `${name}-flavor`, name }] as never,
});

class FakeSupabase {
  readonly revisions = new Map<string, number>();
  readonly states = new Map<string, State>();
  readonly calls: string[] = [];
  readonly delay = new Map<string, number>();
  readonly deltaBases: number[] = [];
  raceAtDeltaCall?: number;

  constructor(names: string[]) {
    for (const name of names) {
      this.revisions.set(name, 1);
      this.states.set(name, branchState(name));
    }
  }
  async rpc(name: string, args: Record<string, unknown>) {
    this.calls.push(name);
    const branch = String(args.p_branch ?? 'legacy');
    const pause = this.delay.get(name) ?? 0;
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    if (name === 'dexter_branch_security') {
      if (args.p_action === 'revision')
        return { data: { revision: this.revisions.get(branch) ?? 0 }, error: null };
      if (args.p_action === 'media_list' || args.p_action === 'notification_status')
        return { data: [], error: null };
    }
    // Base de datos anterior a la vista compacta: PostgREST no encuentra la función.
    if (name === 'dexter_branch_read_staff_compact') return { data: null, error: { code: 'PGRST202' } };
    if (name === 'dexter_branch_read_staff_view')
      return { data: { state: { flavors: [] }, revision: this.revisions.get(branch) }, error: null };
    if (name === 'dexter_branch_read_state') {
      return {
        data: { state: structuredClone(this.states.get(branch)), revision: this.revisions.get(branch) },
        error: null,
      };
    }
    if (name === 'dexter_branch_read_delta') {
      const since = Number(args.p_since);
      this.deltaBases.push(since);
      let revision = this.revisions.get(branch) ?? 0;
      if (this.deltaBases.length === this.raceAtDeltaCall) {
        revision++;
        this.revisions.set(branch, revision);
        this.states.set(branch, {
          ...branchState('latest'),
          flavors: [{ id: 'a-flavor', name: 'latest' }] as never,
        });
      }
      return {
        data: {
          revision,
          changes: {
            flavors: revision > since ? (this.states.get(branch)?.flavors ?? []) : [],
          },
          deleted: [],
        },
        error: null,
      };
    }
    if (name === 'dexter_branch_commit') {
      const revision = (this.revisions.get(branch) ?? 0) + 1;
      this.revisions.set(branch, revision);
      const changes = (args.p_state ?? {}) as Partial<State>;
      const current = this.states.get(branch)!;
      this.states.set(branch, { ...current, ...structuredClone(changes) });
      return { data: { id: crypto.randomUUID(), status: 'accepted', message: 'ok', revision }, error: null };
    }
    throw new Error(`Unexpected RPC ${name}`);
  }
}

const backend = (fake: FakeSupabase, branch: string) =>
  new SupabaseBackend(fake as never, (() => fake) as never, branch);

describe('V6 raw backend cache', () => {
  it('never reuses partial staff data for a complete read on the same worker', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    expect((await store.loadStaffSnapshot()).state.flavors).toEqual([]);
    expect((await store.loadSync(1, true)).state.flavors).toEqual([]);
    expect((await store.loadSync(1, true)).state.flavors).toEqual([]);
    expect((await store.load()).state.flavors[0].name).toBe('a');
    expect((await store.loadStaffSnapshot()).state.flavors[0].name).toBe('a');
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_staff_view')).toHaveLength(1);
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(1);
  });
  it('does one cold read, reuses warm state, then applies a delta', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    expect((await store.load()).state.flavors[0].name).toBe('a');
    expect((await store.load()).state.flavors[0].name).toBe('a');
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(1);

    fake.revisions.set('a', 2);
    fake.states.set('a', { ...branchState('a'), flavors: [{ id: 'a-flavor', name: 'updated' }] as never });
    expect((await store.load()).state.flavors[0].name).toBe('updated');
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(1);
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_delta')).toHaveLength(1);
  });

  it('aísla lecturas simultáneas, deltas y filas del llamador después de confirmar', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    const [first, second] = await Promise.all([store.load(), store.load({ enrich: false })]);
    first.state.flavors[0].name = 'editado';
    expect(second.state.flavors[0].name).toBe('a');
    second.state.settings[0].version = 999;
    const changes = structuredClone(first.state.flavors);
    await store.commit(1, { type: 'v4' } as never, { flavors: changes }, { ok: true } as never);
    changes[0].name = 'posterior';
    const next = await store.loadSync(1);
    expect(next.state.flavors[0].name).toBe('editado');
    expect(next.state.settings[0].version).not.toBe(999);
    next.state.flavors[0].name = 'otro';
    expect((await store.load()).state.flavors[0].name).toBe('editado');
    expect(fake.calls.filter((rpc) => rpc === 'dexter_branch_read_state')).toHaveLength(1);
  });

  it('shares only the same local cache across forBranch wrappers', async () => {
    const fake = new FakeSupabase(['a', 'b']);
    const root = new SupabaseBackend(fake as never, (() => fake) as never);
    await root.forBranch('a').load();
    await root.forBranch('a').load();
    await root.forBranch('b').load();
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(2);
  });

  it('deduplicates concurrent cold reads and resets on a revision rollback', async () => {
    const fake = new FakeSupabase(['a']);
    fake.delay.set('dexter_branch_read_state', 15);
    const store = backend(fake, 'a');
    await Promise.all([store.load(), store.load()]);
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(1);
    fake.revisions.set('a', 0);
    await store.load();
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(2);
  });

  it('uses the observed revision and the same delta for cache and client', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    await store.load();
    fake.revisions.set('a', 2);
    fake.states.set('a', { ...branchState('a'), flavors: [{ id: 'a-flavor', name: 'warm' }] as never });
    fake.raceAtDeltaCall = 1;
    fake.calls.length = 0;
    const result = await store.loadSync(1, false, 2);
    expect(result.revision).toBe(3);
    expect(result.state.flavors[0].name).toBe('latest');
    expect(result.changedIds.flavors).toContain('a-flavor');
    // Sin fotos ni avisos en el delta no se consulta su estado.
    expect(fake.calls).toEqual(['dexter_branch_read_delta']);
  });

  it('reads the complete client delta when the warm cache starts at another revision', async () => {
    const fake = new FakeSupabase(['a']);
    fake.revisions.set('a', 2);
    const store = backend(fake, 'a');
    await store.load();
    fake.revisions.set('a', 3);
    const result = await store.loadSync(1, false, 3);
    expect(result.revision).toBe(3);
    expect(result.changedIds.flavors).toContain('a-flavor');
    expect(fake.deltaBases).toEqual([2, 1]);
  });

  it('bounds locals to four entries and expires entries after the TTL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const fake = new FakeSupabase(['a', 'b', 'c', 'd', 'e']);
      const root = new SupabaseBackend(fake as never, (() => fake) as never);
      for (const branch of ['a', 'b', 'c', 'd', 'e']) await root.forBranch(branch).load();
      await root.forBranch('a').load();
      expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(6);
      vi.advanceTimersByTime(RAW_CACHE_FULL_TTL_MS + 1);
      await root.forBranch('a').load();
      expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tras una pausa pide solo los cambios, pero renueva la vista de empleados', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeSupabase(['a']);
      const store = backend(fake, 'a');
      await store.load();
      vi.advanceTimersByTime(RAW_CACHE_TTL_MS + 1);
      fake.calls.length = 0;
      await store.load({ enrich: false });
      expect(fake.calls).toEqual(['dexter_branch_security']);
      vi.advanceTimersByTime(RAW_CACHE_FULL_TTL_MS);
      fake.revisions.set('a', 2);
      fake.states.set('a', { ...branchState('a'), flavors: [{ id: 'a-flavor', name: 'nuevo' }] as never });
      fake.calls.length = 0;
      expect((await store.load({ enrich: false })).state.flavors[0].name).toBe('nuevo');
      expect(fake.calls).toEqual(['dexter_branch_security', 'dexter_branch_read_delta']);

      const staff = backend(new FakeSupabase(['b']), 'b');
      const calls = (staff as unknown as { client: FakeSupabase }).client.calls;
      await staff.loadSync(1, true);
      vi.advanceTimersByTime(RAW_CACHE_TTL_MS + 1);
      await staff.loadSync(1, true);
      expect(calls.filter((call) => call === 'dexter_branch_read_staff_view')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('conserva la copia si otro proceso avanzó la revisión antes de guardar', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    await store.load();
    fake.revisions.set('a', 2);
    fake.states.set('a', { ...branchState('a'), flavors: [{ id: 'otro', name: 'otro equipo' }] as never });
    await store.commit(2, { type: 'v4' } as never, {}, { ok: true } as never);
    fake.calls.length = 0;
    const next = await store.load({ enrich: false });
    expect(next.revision).toBe(3);
    expect(next.state.flavors.map((flavor) => flavor.name)).toContain('otro equipo');
    expect(fake.calls).toEqual(['dexter_branch_security', 'dexter_branch_read_delta']);
    expect(fake.deltaBases).toEqual([1]);
  });

  it('advances a matching cache after a successful commit', async () => {
    const fake = new FakeSupabase(['a']);
    const store = backend(fake, 'a');
    await store.load();
    await store.commit(
      1,
      { type: 'v4' } as never,
      { flavors: [{ id: 'a-flavor', name: 'committed' }] } as never,
      { ok: true } as never,
    );
    expect((await store.load()).state.flavors[0].name).toBe('committed');
    expect(fake.calls.filter((call) => call === 'dexter_branch_read_state')).toHaveLength(1);
    expect(COLLECTIONS).toContain('audit');
  });
});
