import { effectiveCounts } from './effective-counts.ts';
import { currentMerma, inLossPeriod, mermaDate } from './mermas.ts';
import type { Count, Request, State } from './types.ts';

export function openLoss(request: Request) {
  return request.merma?.state === 'open' || request.merma?.state === 'partial';
}

export function surplusChoices(state: State, request: Request, counts = effectiveCounts(state)) {
  const loss = request.merma;
  if (!loss || loss.article === 'cash' || !currentMerma(state, request) || !openLoss(request)) return [];
  const lossAt = mermaDate(state, request);
  const used = new Map<string, number>();
  for (const row of state.requests) {
    if (row.merma?.article !== loss.article || row.merma.superseded) continue;
    for (const entry of row.merma.recoveries) {
      if (entry.from) used.set(entry.from, (used.get(entry.from) ?? 0) + entry.quantity);
    }
  }
  return counts.flatMap((count) => {
    const at = count.cutoffAt ?? count.at;
    const delta = count.differences?.[loss.article] ?? 0;
    const remaining = delta - (used.get(count.id) ?? 0);
    if (
      remaining <= 0 ||
      at < lossAt ||
      !inLossPeriod(state, at) ||
      loss.discardedSurpluses?.some((item) => item.countId === count.id)
    )
      return [];
    const corrections = state.stock.filter(
      (item) =>
        item.article === loss.article &&
        item.reason === 'inventory_correction' &&
        item.at >= lossAt &&
        item.at <= at &&
        Math.abs(item.quantity + delta) < 0.000001 &&
        !state.stock.some(
          (move) => move.reason === 'inventory_correction_undone' && move.referenceId === item.id,
        ),
    );
    const adjustment = corrections.length === 1 ? corrections[0] : undefined;
    return [{ count, remaining, adjustment }];
  });
}

export function countAlreadyAdjusted(state: State, count: Count, article: string) {
  const shift = state.shifts.find((item) => item.id === count.shiftId);
  return (
    state.stock.some(
      (item) =>
        item.referenceId === count.id &&
        item.article === article &&
        ['audit_adjustment', 'stock_reference', 'v4_employee_count'].includes(item.reason),
    ) ||
    (count.kind === 'closing' && !!shift?.v4EmployeeAdjusted)
  );
}
