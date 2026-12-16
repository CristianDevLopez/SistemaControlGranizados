import { countsOutsideRejectedShifts } from './effective-counts.ts';
import { stockBalances } from './engine.ts';
import type { TankReading } from './tank-levels.ts';
import type { State } from './types.ts';
import { openBagVolumeOunces } from './v5-inventory.ts';

type ReadingRow = {
  id: string;
  recordId: string;
  at: string;
  reading: TankReading;
  source: string;
  bagLevel?: number;
  bagOunces?: number;
  previousBagEmpty?: boolean;
  expectedOunces: number;
  differenceOunces: number;
};

export function tankReadingHistory(state: State): ReadingRow[] {
  const rows: ReadingRow[] = [];
  for (const count of countsOutsideRejectedShifts(state).filter((item) => !item.revisesId)) {
    const at = count.cutoffAt ?? count.at;
    for (const group of [
      {
        readings: count.tankReadings,
        bagLevels: count.openBagLevels,
        bagOunces: undefined,
        source: count.global ? 'Arqueo global' : 'Arqueo',
      },
      {
        readings: count.morningReadings?.tanks,
        bagLevels: count.morningReadings?.openBagLevels,
        bagOunces: count.morningReadings?.openBagOunces,
        source: 'Lectura de la mañana',
      },
    ]) {
      if (!group.readings?.length) continue;
      const expected = count.expectedItems ?? stockBalances(state, at);
      for (const reading of group.readings) {
        const article = 'liquid:' + reading.flavorId;
        const bagLevel = group.bagLevels?.[reading.flavorId];
        const bagOunces =
          group.bagOunces?.[reading.flavorId] ??
          (bagLevel === undefined ? undefined : openBagVolumeOunces(state, reading.flavorId, bagLevel));
        const measured = group.readings
          .filter((tank) => tank.flavorId === reading.flavorId)
          .reduce((total, tank) => total + tank.ounces, bagOunces ?? 0);
        const expectedOunces = expected[article] ?? 0;
        rows.push({
          id: [count.id, group.source, reading.machineId].join(':'),
          recordId: count.id,
          at,
          reading,
          source: group.source,
          bagLevel,
          bagOunces,
          expectedOunces,
          differenceOunces: measured - expectedOunces,
        });
      }
    }
  }
  for (const bag of state.bags.filter((item) => !item.voidedAt && item.tankReading)) {
    const reading = bag.tankReading!;
    const article = 'liquid:' + reading.flavorId;
    const opening = state.stock.find((move) => move.referenceId === bag.id && move.article === article);
    const expectedOunces = (stockBalances(state, bag.openedAt)[article] ?? 0) - (opening?.quantity ?? 0);
    rows.push({
      id: bag.id,
      recordId: bag.id,
      at: bag.openedAt,
      reading,
      source: 'Antes de abrir bolsa',
      previousBagEmpty: bag.previousBagEmpty,
      expectedOunces,
      differenceOunces: reading.ounces - expectedOunces,
    });
  }
  for (const request of state.requests) {
    const result = request.liquidAlert?.reading;
    if (!result) continue;
    for (const reading of result.tanks)
      rows.push({
        id: request.id + ':' + reading.machineId,
        recordId: request.id,
        at: result.measuredAt,
        reading,
        source: 'Aviso de líquido',
        bagLevel: result.bagLevel,
        bagOunces: result.bagOunces,
        expectedOunces: result.expectedOunces,
        differenceOunces: result.differenceOunces,
      });
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}
