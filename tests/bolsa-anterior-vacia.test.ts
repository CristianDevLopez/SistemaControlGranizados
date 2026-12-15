import { expect, test } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { fixture, admin, other, cashier, ids, cmd } from './support/fixture.ts';
import { applyCommand } from '../src/domain/engine.ts';
import { machines } from '../src/domain/v5-inventory.ts';
import { tankReadingHistory } from '../src/domain/tank-reading-history.ts';
import { exportZip } from '../src/lib/export.ts';
import type { State, CommandType } from '../src/domain/types.ts';

// E1-06: al abrir una bolsa, "¿La bolsa anterior quedó vacía?" detrás de un interruptor apagado.
// La respuesta es solo un dato para calibrar: no cambia ningún cálculo.
const at = '2026-12-01T18:00:00.000Z',
  later = '2026-12-01T20:00:00.000Z';
const execute = (s: State, type: CommandType, p: Record<string, unknown>, actor = admin, time = at) =>
  applyCommand(s, cmd(type, p, actor, { at: time, configVersion: s.settings[0].version }), actor, time);
const approve = (result: ReturnType<typeof execute>) =>
  execute(result.state, 'resolve_change', { requestId: result.result.referenceId, approve: true }, other)
    .state;

function withMarks() {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  s.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z' };
  const rows = machines(s).map((m) => ({ ...m, marks: [1.5, 3, 4.5, 6] }));
  s = approve(execute(s, 'v4', { action: 'inventory_configure', machines: rows }));
  return s;
}
const openBag = (s: State, extra: Record<string, unknown> = {}, time = at) =>
  execute(
    s,
    'open_bag',
    {
      flavorId: ids.flavor,
      machineId: machines(s)[0].id,
      machineZone: 'below_minimum',
      schemaVersion: 6,
      ...extra,
    },
    cashier,
    time,
  ).state;

test('E1-06 el interruptor viene apagado y otro admin aprueba prenderlo', () => {
  const s = withMarks();
  expect(s.settings[0].v5?.askPreviousBagEmpty).toBeUndefined();
  const on = approve(execute(s, 'v4', { action: 'inventory_configure', askPreviousBagEmpty: true }));
  expect(on.settings[0].v5?.askPreviousBagEmpty).toBe(true);
  const off = approve(execute(on, 'v4', { action: 'inventory_configure', askPreviousBagEmpty: false }));
  expect(off.settings[0].v5?.askPreviousBagEmpty).toBe(false);
});

test('E1-06 guarda la respuesta como dato y la bolsa anterior se cierra igual', () => {
  const first = openBag(withMarks());
  const previous = first.bags.at(-1)!;
  expect(previous).not.toHaveProperty('previousBagEmpty');

  const answeredNo = openBag(first, { previousBagEmpty: 'no' }, later);
  const answeredYes = openBag(first, { previousBagEmpty: 'yes' }, later);
  const unanswered = openBag(first, {}, later);
  expect(answeredNo.bags.at(-1)!.previousBagEmpty).toBe(false);
  expect(answeredYes.bags.at(-1)!.previousBagEmpty).toBe(true);
  expect(unanswered.bags.at(-1)).not.toHaveProperty('previousBagEmpty');

  // Con "No", la anterior se da por terminada igual que hoy y el inventario no cambia.
  for (const s of [answeredNo, answeredYes])
    expect(s.bags.find((b) => b.id === previous.id)?.exhaustedAt).toBe(later);
  const withoutId = (s: State) => s.stock.map(({ id: _id, eventId: _e, referenceId: _r, ...m }) => m);
  expect(withoutId(answeredNo)).toEqual(withoutId(unanswered));

  expect(() => openBag(first, { previousBagEmpty: 'tal vez' }, later)).toThrow(/anterior quedó vacía/);
});

test('E1-06 la respuesta sale en lecturas_tanques.csv en la fila "Antes de abrir bolsa"', () => {
  const s = openBag(openBag(withMarks()), { previousBagEmpty: 'no' }, later);
  const rows = tankReadingHistory(s).filter((r) => r.source === 'Antes de abrir bolsa');
  expect(rows.map((r) => r.previousBagEmpty)).toEqual([false, undefined]);

  const files = unzipSync(
    exportZip({ state: s, profiles: [], devices: [], exportedAt: later, schemaVersion: 1 }),
  );
  const csv = strFromU8(files['lecturas_tanques.csv']).split('\n');
  const header = csv[0].split(',');
  const column = header.indexOf('"bolsa_anterior_vacia"');
  expect(column).toBeGreaterThan(header.indexOf('"origen"'));
  const answered = csv.find((line) => line.includes(later));
  expect(answered).toContain('"Antes de abrir bolsa","No"');
  expect(strFromU8(files['bags.csv'])).toContain('previousBagEmpty');
});
