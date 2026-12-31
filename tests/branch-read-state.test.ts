import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { COLLECTIONS } from '../src/domain/types.ts';
import { admin } from './support/fixture.ts';

it('conserva el estado completo por local, su revisión y el desempate por id', async () => {
  const migrations = [
    '20261231001500_dexter_branch_read_state.sql',
    '20261231001501_dexter_revision_conflict.sql',
    '20261231002500_dexter_branch_read_bounded.sql',
  ];
  const backend = await PgBackend.create({ beforeMigration: migrations[0] });
  const { db } = backend;
  try {
    const access = await backend.platform(admin.id, 'access');
    const branch = access.legacyBranchId;
    const other = await backend.platform(admin.id, 'branch_create', {
      businessId: access.businesses[0].id,
      name: 'Segunda sede',
      city: 'Medellín',
    });
    expect(other.id).toBeTruthy();
    expect(other.id).not.toBe(branch);
    await db.query(
      `insert into public.audit(id, branch_id, data, updated_at)
        select id, $1, jsonb_build_object('id', id, 'n', n), timestamp '2026-01-01' + (n % 3) * interval '1 minute'
        from (select n, gen_random_uuid() id from generate_series(1, 120) n) events`,
      [branch],
    );
    await db.query('update private.branch_runtime set revision=124 where branch_id=$1', [branch]);
    const read = async () =>
      (
        await db.query<{ value: { state: Record<string, unknown[]>; revision: number } }>(
          'select public.dexter_branch_read_state($1) as value',
          [branch],
        )
      ).rows[0].value;
    const before = await read();
    const second = await backend.forBranch(other.id).load();
    for (const migration of migrations)
      await db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
    await db.exec('set role service_role');
    const after = await read();
    expect(after).toEqual(before);
    expect(after.revision).toBe(124);
    expect(Object.keys(after.state).sort()).toEqual([...COLLECTIONS].sort());
    expect(after.state.audit.length).toBeGreaterThanOrEqual(120);
    expect(await backend.forBranch(other.id).load()).toEqual(second);
    expect(second.state.audit.length).toBeLessThan(120);
  } finally {
    await db.close();
  }
}, 60000);
