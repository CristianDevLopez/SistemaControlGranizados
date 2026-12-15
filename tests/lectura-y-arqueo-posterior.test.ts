import { expect, it } from 'vitest';
import { stockBalances } from '../src/domain/engine.ts';
import { captureMorningReadings } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, run } from './support/fixture.ts';

// Caso de la revisión del PR #50: el aviso se resuelve con la lectura de la mañana, pero después
// de esa lectura ya hubo un arqueo del mismo sabor, y al resolver faltan bolsas selladas.
// El arqueo ya dejó conciliados el líquido y las bolsas: resolver el aviso no los debe mover.
const alertAt = '2026-10-23T14:30:00.000Z';
const openedAt = '2026-10-23T14:45:00.000Z';
const measuredAt = '2026-10-23T15:00:00.000Z';
const soldAt = '2026-10-23T15:30:00.000Z';
const auditAt = '2026-10-23T15:45:00.000Z';
const liquid = 'liquid:' + ids.flavor;
const sealed = 'sealed_bag:' + ids.flavor;

function move(state: State, article: string, quantity: number, at: string, reason: string) {
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    article,
    quantity,
    at,
    by: admin.id,
    reason,
    referenceId: crypto.randomUUID(),
  });
}

function caso(audit: { liquid?: number; sealed?: number }, sealedCount = 1) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  const requestId = crypto.randomUUID();
  state.requests.push({
    id: requestId,
    by: 'system',
    type: 'difference',
    status: 'pending',
    at: alertAt,
    notes: 'Se vendió más líquido del que había',
    liquidAlert: {
      flavorId: ids.flavor,
      kind: 'unregistered_bag',
      cycleId: 'activation',
      estimatedOunces: -400,
    },
  });
  move(state, liquid, -400, alertAt, 'initial');
  move(state, sealed, 3, alertAt, 'initial');
  const countId = crypto.randomUUID();
  state.counts.push({
    id: countId,
    at: measuredAt,
    by: cashier.id,
    shiftId: ids.shift,
    kind: 'opening',
    items: {},
    notes: '',
    morningReadings: captureMorningReadings(state, {
      machineLevels: { [ids.flavor]: 0.125 },
      openBagLevels: { [ids.flavor]: 0 },
    }),
  });
  move(state, liquid, -30, soldAt, 'delivery');
  // El arqueo del mismo sabor, después de la lectura, concilia lo que contó.
  if (audit.liquid !== undefined) move(state, liquid, audit.liquid, auditAt, 'audit_adjustment');
  if (audit.sealed !== undefined) move(state, sealed, audit.sealed, auditAt, 'audit_adjustment');
  const payload = {
    action: 'liquid_alert_reading',
    requestId,
    morningCountId: countId,
    sealedCount,
    openedAt,
  };
  return { state, payload };
}

it('Revisión PR #50: con un arqueo posterior de líquido y bolsas, resolver con la lectura no mueve los saldos conciliados', () => {
  const { state, payload } = caso({ liquid: 500, sealed: -1 });
  const before = stockBalances(state);
  expect(before[sealed]).toBe(2);
  const next = run(state, 'v4', payload, admin).state;
  const after = stockBalances(next);
  expect(after[liquid]).toBeCloseTo(before[liquid], 2);
  expect(after[sealed]).toBe(before[sealed]);
  expect(next.stock.filter((m) => m.reason === 'open_bag')).toHaveLength(0);
  expect(next.requests[0]).toMatchObject({
    status: 'approved',
    resolutionNotes:
      'Resuelto con lectura · Sin ajuste: una medición posterior ya ajustó este sabor · Falta 1 bolsa sellada: revisar en el siguiente arqueo',
  });
});

it('Revisión PR #50: con un arqueo posterior solo de bolsas, resolver con la lectura no mueve las bolsas conciliadas', () => {
  const { state, payload } = caso({ sealed: -1 });
  const before = stockBalances(state);
  const next = run(state, 'v4', payload, admin).state;
  expect(stockBalances(next)[sealed]).toBe(before[sealed]);
  expect(next.stock.filter((m) => m.reason === 'open_bag')).toHaveLength(0);
  expect(next.requests[0].resolutionNotes).toBe(
    'Resuelto con lectura · Falta 1 bolsa sellada: revisar en el siguiente arqueo',
  );
});

it('Revisión PR #50: sin conteos posteriores, la bolsa que falta se sigue registrando como apertura', () => {
  // Sin arqueo hay 3 selladas esperadas y se cuentan 2: falta 1.
  const { state, payload } = caso({}, 2);
  const before = stockBalances(state);
  const next = run(state, 'v4', payload, admin).state;
  const openings = next.stock.filter((m) => m.reason === 'open_bag');
  expect(openings.map((m) => [m.article, m.at])).toEqual([
    [sealed, openedAt],
    [liquid, openedAt],
  ]);
  expect(stockBalances(next)[sealed]).toBe(before[sealed] - 1);
  expect(next.requests[0].resolutionNotes).toBe('Resuelto con lectura');
});
