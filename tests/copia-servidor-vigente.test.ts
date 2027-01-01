import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { COLLECTIONS, type State } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { PgliteSupabase } from './support/supabase-pglite.ts';
import { admin, cashier, cmd, ids } from './support/fixture.ts';

let db: PgBackend, branch: string;
beforeAll(async () => {
  db = await PgBackend.create();
  branch = (await db.platform(admin.id, 'access')).legacyBranchId;
}, 60000);
afterAll(async () => db?.db.close());

const worker = () => {
  const client = new PgliteSupabase(db.db);
  return { client, store: client.backend().forBranch(branch) };
};
// Una fila editada conserva su lugar en la copia y cambia de lugar en una lectura completa.
const sorted = (state: State) =>
  Object.fromEntries(
    COLLECTIONS.map((key) => [
      key,
      [...(state[key] as { id: string }[])].sort((a, b) => a.id.localeCompare(b.id)),
    ]),
  );

it('tras una pausa con altas, ediciones y borrados de otros equipos da lo mismo que leer todo', async () => {
  const clock = vi.spyOn(Date, 'now');
  try {
    const start = performance.timeOrigin + performance.now();
    clock.mockReturnValue(start);
    const first = worker();
    const before = await first.store.load();

    const other = worker();
    const expense = crypto.randomUUID();
    const flavor = before.state.flavors.find((item) => item.id === ids.flavor)!;
    await other.store.commit(
      before.revision,
      cmd('expense', {}, cashier, { branchId: branch }),
      {
        flavors: [{ ...flavor, name: 'Editado en otro equipo' }],
        expenses: [{ id: expense, shiftId: ids.shift, status: 'approved', amount: 900 } as never],
      },
      { status: 'accepted', message: 'ok' } as never,
    );
    await db.db.query('delete from public.flavors where branch_id=$1 and id=$2', [branch, ids.plain]);

    // Una venta guardada en este proceso con una lectura parcial, sobre una revisión más nueva que su copia.
    const taste = crypto.randomUUID();
    await first.store.commit(
      await first.store.revision(),
      cmd('taste', {}, cashier, { branchId: branch }),
      { stock: [{ id: taste, eventId: taste, article: 'supply:sample', quantity: -1 } as never] },
      { status: 'accepted', message: 'ok' } as never,
    );

    clock.mockReturnValue(start + 5 * 60_000);
    first.client.calls.length = 0;
    const reused = await first.store.load();
    expect(first.client.reads().names).toContain('dexter_branch_read_delta');
    expect(first.client.reads().names).not.toContain('dexter_branch_read_state');

    const fresh = worker();
    const full = await fresh.store.load();
    expect(fresh.client.reads().names).toContain('dexter_branch_read_state');
    expect(reused.revision).toBe(full.revision);
    expect(sorted(reused.state)).toEqual(sorted(full.state));
    expect(reused.state.flavors.map((item) => item.id)).not.toContain(ids.plain);
    expect(reused.state.expenses.map((item) => item.id)).toContain(expense);
    expect(reused.state.stock.map((item) => item.id)).toContain(taste);
  } finally {
    clock.mockRestore();
  }
});
