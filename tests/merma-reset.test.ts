import { expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { currentMerma, inLossPeriod } from '../src/domain/mermas.ts';
import { dashboardData } from '../src/domain/dashboard.ts';
import { liquidFortnight } from '../src/domain/liquid.ts';
import { fixture, admin, ids, run } from './support/fixture.ts';
import type { Request } from '../src/domain/types.ts';

const merma = (at: string): Request => ({
  id: crypto.randomUUID(),
  by: admin.id,
  at,
  type: 'difference',
  status: 'approved',
  notes: 'Prueba',
  merma: {
    type: 'Cierre',
    article: 'cash',
    quantity: 100,
    unitCost: 1,
    saleValue: 1,
    sourceId: 'original',
    state: 'open',
    recoveries: [],
    history: [],
  },
});
const ready = () => {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { lossTrackingFrom: '2026-11-28' };
  return state;
};

it('el reporte de líquido corta las mermas anteriores y conserva el saldo físico de entrada', () => {
  const state = ready();
  state.stock = [
    { reason: 'initial', quantity: 100, at: '2026-11-26T12:00:00Z' },
    { reason: 'approved_damage', quantity: -10, at: '2026-11-27T12:00:00Z' },
    { reason: 'approved_damage', quantity: -2, at: '2026-11-28T12:00:00Z' },
  ].map((m) => ({
    ...m,
    id: crypto.randomUUID(),
    article: 'liquid:' + ids.flavor,
    by: admin.id,
    eventId: crypto.randomUUID(),
    referenceId: 'prueba',
  }));
  const before = structuredClone(state);
  const row = liquidFortnight(state, '2026-11-28', new Date('2026-11-28T18:00:00Z')).find(
    (r) => r.flavorId === ids.flavor,
  )!;
  expect(row.waste).toBe(2);
  expect(row.opening.ounces).toBe(90);
  expect(row.closing.ounces).toBe(88);
  expect(state).toEqual(before);
});

it('reinicia las cifras en medianoche colombiana y conserva las mermas y recuperaciones históricas', () => {
  const state = ready();
  const old = merma('2026-11-28T04:59:59.999Z');
  old.merma!.recoveries.push({
    id: 'recuperacion',
    by: admin.id,
    at: old.at,
    kind: 'money',
    quantity: 25,
    amount: 25,
    notes: 'Histórica',
  });
  const current = merma('2026-11-28T05:00:00.000Z');
  state.requests.push(old, current);
  const before = structuredClone(state);
  expect(currentMerma(state, old)).toBe(false);
  expect(currentMerma(state, current)).toBe(true);
  expect(dashboardData(state, { from: '2026-11-01', to: '2026-11-30', shiftId: '' })).toMatchObject({
    lossCost: 100,
    lossRecovered: 0,
    netLoss: 100,
  });
  expect(state).toEqual(before);
  delete state.settings[0].v4!.lossTrackingFrom;
  expect(currentMerma(state, old)).toBe(true);
});

it('una revisión posterior de un cierre antiguo no reintroduce la merma ni admite conciliarla', () => {
  const state = ready();
  const old = merma('2026-11-29T18:00:00Z');
  old.merma!.shiftId = ids.shift;
  state.counts.push({
    id: 'original',
    kind: 'closing',
    shiftId: ids.shift,
    by: admin.id,
    at: '2026-11-27T23:00:00-05:00',
    items: {},
    notes: '',
  });
  state.requests.push(old);
  const before = structuredClone(state);
  expect(currentMerma(state, old)).toBe(false);
  expect(() =>
    run(
      state,
      'v4',
      { action: 'reconcile', mermaId: old.id, kind: 'reopen', notes: 'Intento tardío' },
      admin,
    ),
  ).toThrow(/historial anterior/);
  expect(state).toEqual(before);
  expect(inLossPeriod(state, '2026-11-28T05:00:00Z')).toBe(true);
});

it('el corte se aplica solo al local solicitado y mantiene intactos los registros y demás ajustes', async () => {
  const db = new PGlite();
  try {
    await db.exec(
      'create schema private; create table public.settings(branch_id uuid primary key,data jsonb); create table private.branch_runtime(branch_id uuid primary key,revision integer);',
    );
    const branch = '1a7ad53e-b81a-4fa9-b02f-44eb103f2bcd';
    const config = { version: 26, v4: { lossDays: 30, candyTolerance: 0.1 } };
    for (const id of [branch, ids.shift]) {
      await db.query('insert into public.settings values($1,$2)', [id, config]);
      await db.query('insert into private.branch_runtime values($1,1)', [id]);
    }
    await db.exec(
      await readFile(
        new URL('../supabase/migrations/20261128184526_merma_tracking_reset.sql', import.meta.url),
        'utf8',
      ),
    );
    const rows = (await db.query<{ branch_id: string; data: typeof config }>('select * from public.settings'))
      .rows;
    expect(rows.find((r) => r.branch_id === branch)?.data).toEqual({
      ...config,
      v4: { ...config.v4, lossTrackingFrom: '2026-11-28' },
    });
    expect(rows.find((r) => r.branch_id === ids.shift)?.data).toEqual(config);
  } finally {
    await db.close();
  }
});
