import { effectiveCounts } from './effective-counts.ts';
import { currentMerma, inLossPeriod, mermaDate } from './mermas.ts';
import { absorbedSurplus } from './pending-damage.ts';
import { measuringCounts, voidAbsorbedSurplus } from './pending-void.ts';
import type { Count, Request, State } from './types.ts';

export function openLoss(request: Request) {
  return request.merma?.state === 'open' || request.merma?.state === 'partial';
}

function countsAwaitingReview(state: State) {
  const pending = new Set(state.settings[0].auditRequest?.attempts);
  for (const request of state.requests)
    if (
      request.type === 'difference' &&
      request.status === 'pending' &&
      request.referenceId &&
      !request.supplySurplus &&
      !request.liquidAlert
    )
      pending.add(request.referenceId);

  for (const shift of state.shifts) {
    if (shift.status === 'rejected') continue;
    const opening = shift.blindOpening;
    if (opening && ['recount', 'review', 'audit', 'authorized'].includes(opening.status)) {
      for (const id of [...(opening.countIds ?? []), ...(opening.auditCountIds ?? [])]) pending.add(id);
      if (shift.openingCountId) pending.add(shift.openingCountId);
    }
    const closing = shift.closingReview;
    if (
      ['recount', 'ready'].includes(shift.blindClosing?.status ?? '') ||
      (closing && closing.status !== 'approved') ||
      closing?.inventoryVerification?.status === 'pending'
    ) {
      for (const id of shift.blindClosing?.countIds ?? []) pending.add(id);
      if (shift.closingCountId) pending.add(shift.closingCountId);
      if (closing?.countId) pending.add(closing.countId);
    }
  }
  return pending;
}

export function surplusChoices(state: State, request: Request, counts = effectiveCounts(state)) {
  const loss = request.merma;
  if (!loss || loss.article === 'cash' || !currentMerma(state, request) || !openLoss(request)) return [];
  const lossAt = mermaDate(state, request);
  const pendingCounts = countsAwaitingReview(state);
  const used = new Map<string, number>();
  for (const row of state.requests) {
    if (row.merma?.article !== loss.article || row.merma.superseded) continue;
    for (const entry of row.merma.recoveries) {
      if (entry.from) used.set(entry.from, (used.get(entry.from) ?? 0) + entry.quantity);
    }
  }
  let measuring: Count[] | undefined;
  return counts.flatMap((count) => {
    const at = count.cutoffAt ?? count.at;
    const delta = count.differences?.[loss.article] ?? 0;
    // Lo que sobró porque un daño reportado no pasó (se rechazó), o porque una venta anulada no se
    // preparó y el conteo no la esperaba, no es un sobrante real.
    const remaining =
      delta -
      (used.get(count.id) ?? 0) -
      absorbedSurplus(state, count, loss.article) -
      (delta > 0
        ? voidAbsorbedSurplus(state, count, loss.article, (measuring ??= measuringCounts(state)))
        : 0);
    if (
      pendingCounts.has(count.id) ||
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
