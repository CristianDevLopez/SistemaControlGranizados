import { expect, it } from 'vitest';
import { stockBalances } from '../src/domain/engine.ts';
import { readingForLiquidAlert } from '../src/domain/liquid-alerts.ts';
import { captureMorningReadings } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, NOW, run } from './support/fixture.ts';

// Arreglo 1: la lectura del tanque se compara con lo que la app creía a la hora de la lectura.
// Caso confirmado: lectura a las 3:00 p. m., se venden 30 oz a las 3:30 y el admin aplica la lectura
// a las 4:00. Antes la cuenta quedaba en la lectura y se borraban las 30 oz vendidas.
const alertAt = '2026-10-23T14:30:00.000Z';
const measuredAt = '2026-10-23T15:00:00.000Z';
const soldAt = '2026-10-23T15:30:00.000Z';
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

function readingThenSale() {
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
      estimatedOunces: -60,
    },
  });
  move(state, liquid, -60, alertAt, 'initial');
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
  const reading = state.counts[0].morningReadings!.tanks[0].ounces;
  const payload = { action: 'liquid_alert_reading', requestId, morningCountId: countId };
  return { state, requestId, payload, reading };
}

it('Arreglo 1: aplicar tarde la lectura de la mañana conserva lo vendido después', () => {
  const { state, payload, reading } = readingThenSale();
  expect(stockBalances(state)[liquid]).toBe(-90);
  const next = run(state, 'v4', payload, admin).state;
  // La cuenta queda en la lectura menos las 30 oz vendidas a las 3:30, no en la lectura.
  expect(stockBalances(next)[liquid]).toBeCloseTo(reading - 30, 2);
  expect(next.requests[0].liquidAlert?.reading).toMatchObject({
    measuredAt,
    expectedOunces: -60,
    differenceOunces: expect.closeTo(reading + 60, 2),
    adjustmentOunces: expect.closeTo(reading + 60, 2),
  });
  expect(next.requests[0].resolutionNotes).toBe('Resuelto con lectura');
});

it('Arreglo 1: lo que ve el admin antes de aplicar compara con la hora de la lectura', () => {
  const { state, requestId } = readingThenSale();
  const preview = readingForLiquidAlert(
    state,
    state.requests.find((r) => r.id === requestId)!,
    NOW,
    undefined,
    state.counts[0],
  )!;
  expect(preview.measuredAt).toBe(measuredAt);
  expect(preview.expectedOunces).toBe(-60);
});

it('Arreglo 1: una lectura tomada ahora sigue comparando con el saldo actual', () => {
  const { state, requestId } = readingThenSale();
  const levels = { machineLevels: { [ids.flavor]: 0.125 }, openBagLevels: { [ids.flavor]: 0 } };
  const payload = { action: 'liquid_alert_reading', requestId, reading: levels };
  const next = run(state, 'v4', payload, admin).state;
  const read = next.requests[0].liquidAlert!.reading!;
  expect(read.measuredAt).toBe(NOW);
  expect(read.expectedOunces).toBe(-90);
  expect(stockBalances(next)[liquid]).toBeCloseTo(read.ounces, 2);
});

it('Arreglo 1: si otra medición ajustó el sabor después de la lectura, la lectura no vuelve a ajustar', () => {
  const { state, payload } = readingThenSale();
  move(state, liquid, 75, '2026-10-23T15:45:00.000Z', 'audit_adjustment');
  const before = stockBalances(state)[liquid];
  const next = run(state, 'v4', payload, admin).state;
  expect(stockBalances(next)[liquid]).toBe(before);
  expect(next.stock.filter((m) => m.reason === 'liquid_reading_adjustment')).toHaveLength(0);
  expect(next.requests[0]).toMatchObject({
    status: 'approved',
    resolutionNotes: 'Resuelto con lectura · Sin ajuste: una medición posterior ya ajustó este sabor',
    liquidAlert: { reading: { adjustmentOunces: 0 } },
  });
});
