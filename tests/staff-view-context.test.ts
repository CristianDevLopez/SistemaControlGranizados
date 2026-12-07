import { expect, it } from 'vitest';
import { employeeView } from '../src/domain/employee-view.ts';
import { operationalHistory } from '../src/domain/operational-history.ts';
import { counterChanges, counterState } from '../src/server/counter-state.ts';
import { applyCommand } from '../src/domain/engine.ts';
import { applyRawDelta, type RawDelta, type RawSnapshot } from '../src/server/raw-cache.ts';
import { type State } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, support } from './support/fixture.ts';

it('preserva la vista en dos equipos, incluidos los conteos antiguos y los eventos pendientes', async () => {
  const db = await PgBackend.create();
  try {
    const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
    const store = db.forBranch(branch);
    async function insert(table: string, data: object) {
      const id = crypto.randomUUID();
      await db.db.query(`insert into public.${table}(id,branch_id,data) values($1,$2,$3)`, [
        id,
        branch,
        { id, ...data },
      ]);
      return id;
    }
    const size = (await store.load()).state.sizes[0].id;
    await insert('packages', {
      sizeId: size,
      units: 20,
      shiftId: ids.shift,
      openedAt: '2026-10-23T15:00:00Z',
      by: cashier.id,
    });
    const count = await insert('counts', {
      kind: 'closing',
      shiftId: ids.shift,
      at: NOW,
      items: { ['cup:' + size]: 2 },
    });
    const eventId = crypto.randomUUID();
    await insert('audit', {
      action: 'resolve_count',
      eventId,
      deviceId: cashier.deviceId,
      referenceId: count,
      at: NOW,
    });
    await insert('audit', {
      action: 'newer',
      eventId: crypto.randomUUID(),
      deviceId: cashier.deviceId,
      at: '2026-10-24T12:00:00.000Z',
    });
    await insert('audit', {
      action: 'ordinary',
      deviceId: cashier.deviceId,
      eventId: crypto.randomUUID(),
      at: '2026-10-20T12:00:00.000Z',
    });
    async function compare(bootstrap: boolean, pending: string[]) {
      const full = (await store.load()).state;
      const raw = await db.db.query<{ v: { state: State } }>(
        'select public.dexter_branch_read_staff_view($1,$2) v',
        [branch, bootstrap],
      );
      const project = (s: State, actor: typeof cashier) =>
        employeeView(bootstrap ? operationalHistory(s, pending, []) : s, actor);
      for (const actor of [cashier, support]) {
        expect(project(counterState(raw.rows[0].v.state), actor)).toEqual(project(full, actor));
      }
      return project(full, cashier).packages[0].openingVoidBlock;
    }
    expect(await compare(false, [])).toBeTruthy();
    expect(await compare(true, [])).toBeUndefined();
    const retained = await db.db.query<{ n: number }>(
      "select jsonb_array_length(public.dexter_branch_read_staff_view($1,true) #> '{state,audit}') n",
      [branch],
    );
    expect(retained.rows[0].n).toBe(2);
    // A legacy local offset still wins exactly where Date.parse put it in the old bootstrap.
    await insert('audit', {
      action: 'legacy',
      deviceId: cashier.deviceId,
      eventId: crypto.randomUUID(),
      at: '2026-10-24T07:01:00-05:00',
    });
    expect(await compare(true, [])).toBeUndefined();
    expect(await compare(true, [eventId])).toBeTruthy();
    await insert('stock', { eventId, article: 'cup:' + size, quantity: 2, at: NOW });
    expect(await compare(true, [])).toBeTruthy();
    const before = await store.load();
    const snapshot = await db.db.query<{ value: RawSnapshot }>(
      'select public.dexter_branch_read_staff_view($1,true) value',
      [branch],
    );
    expect(snapshot.rows[0].value.state.cupBalances).toEqual({ ['cup:' + size]: 2 });
    const opening = cmd('open_package', { quantities: { [size]: 1 } }, cashier, { branchId: branch });
    const applied = applyCommand(before.state, opening, cashier, NOW);
    const result = await store.commit(
      before.revision,
      opening,
      counterChanges(before.state, applied.state),
      applied.result,
    );
    expect(result.status).toBe('accepted');
    const delta = await db.db.query<{ value: RawDelta }>(
      'select public.dexter_branch_read_staff_delta($1,$2) value',
      [branch, snapshot.rows[0].value.revision],
    );
    const updated = applyRawDelta(snapshot.rows[0].value, delta.rows[0].value);
    const staff = employeeView(counterState(updated.state), cashier);
    expect(updated.state.cupBalances?.['cup:' + size]).toBe(2 + before.state.settings[0].cupPackageUnits);
    expect(staff.cupsOutOfStock?.['cup:' + size]).toBe(false);
    expect(staff.cupBalances).toBeUndefined();
    expect(staff.stock).toEqual([]);
  } finally {
    await db.db.close();
  }
});
