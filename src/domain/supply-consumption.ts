import { isConsumableSupply } from './supplies.ts';
import { isGlobalCountApproved } from './v5-inventory.ts';
import type { Count, State } from './types.ts';

export type SupplyObservation = {
  kind: 'consumption' | 'surplus';
  quantity: number;
  from?: string;
  to: string;
};

const cutoff = (count: Count) => count.cutoffAt ?? count.at;
const day = 86400000;

export function recordSupplyObservations(state: State, count: Count) {
  if (!count.global) return;
  const globals = state.counts
    .filter((item) => cutoff(item) < cutoff(count) && isGlobalCountApproved(state, item))
    .sort((a, b) => cutoff(b).localeCompare(cutoff(a)));
  for (const [article, actual] of Object.entries(count.items)) {
    if (!isConsumableSupply(state, article)) continue;
    const difference = actual - (count.expectedItems?.[article] ?? 0);
    if (!difference) continue;
    const previous = globals.find((item) => Object.hasOwn(item.items, article));
    (count.supplyObservations ??= {})[article] = {
      kind: difference < 0 ? 'consumption' : 'surplus',
      quantity: Math.abs(difference),
      from: previous && cutoff(previous),
      to: cutoff(count),
    };
    if (count.differences) count.differences[article] = 0;
  }
}

export function approvedSupplyCounts(state: State) {
  return state.counts
    .filter((count) => isGlobalCountApproved(state, count))
    .sort((a, b) => cutoff(b).localeCompare(cutoff(a)));
}

export function supplyCoverage(counts: Count[], article: string, balance: number, today: string) {
  const [last, previous] = counts.filter((count) => Object.hasOwn(count.items, article));
  if (!last) return undefined;
  const days = previous && (Date.parse(cutoff(last)) - Date.parse(cutoff(previous))) / day;
  const consumption = last.supplyObservations?.[article];
  const estimatedUse = consumption
    ? consumption.kind === 'consumption'
      ? consumption.quantity
      : 0
    : Math.max(0, (last.expectedItems?.[article] ?? last.items[article]) - last.items[article]);
  const weekly = days && days > 0 ? (estimatedUse * 7) / days : undefined;
  const until =
    weekly && weekly > 0
      ? new Date(Date.parse(today) + ((Math.max(0, balance) * 7) / weekly) * day).toISOString()
      : undefined;
  return { quantity: last.items[article], at: cutoff(last), weekly, until };
}
