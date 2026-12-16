import { effectiveSupplyObservations } from './supply-consumption.ts';
import type { Count, State } from './types.ts';

export function countsOutsideRejectedShifts(state: State) {
  const rejected = new Set(state.shifts.filter((s) => s.status === 'rejected').map((s) => s.id));
  return state.counts.filter((count) => !count.shiftId || !rejected.has(count.shiftId));
}

export function effectiveCounts(state: State): Count[] {
  const superseded = new Set<string>();
  const audited = new Set<string>();
  const originals = new Map(state.counts.map((count) => [count.id, count]));
  const cutoff = (count: Count) => count.cutoffAt ?? count.at;
  const counts = countsOutsideRejectedShifts(state)
    .map((count) => {
      if (count.cutoffAt || !count.revisesId) return count;
      const original = originals.get(count.revisesId);
      return original ? { ...count, cutoffAt: cutoff(original) } : count;
    })
    .reverse()
    .sort(
      (a, b) =>
        cutoff(b).localeCompare(cutoff(a)) ||
        b.at.localeCompare(a.at) ||
        (b.blindAttempt ?? 0) - (a.blindAttempt ?? 0),
    );

  for (const count of counts) {
    const batch = count.auditId ?? count.globalBatchId;
    if (!batch) continue;
    if (audited.has(batch)) superseded.add(count.id);
    else audited.add(batch);
  }
  for (const shift of state.shifts) {
    for (const attempts of [shift.blindOpening?.countIds, shift.blindClosing?.countIds])
      attempts?.slice(0, -1).forEach((id) => superseded.add(id));

    const latestClosing =
      shift.closingReview?.status === 'approved' ? shift.closingReview.countId : undefined;
    const versions = shift.closingFlow?.versions.map(({ countId }) => countId) ?? [];
    const current = latestClosing ?? versions.at(-1) ?? shift.closingCountId;
    if (current) {
      for (const id of [...versions, shift.closingCountId, ...(shift.blindClosing?.countIds ?? [])])
        if (id && id !== current) superseded.add(id);
    }
    for (const proposal of shift.v4Reviews ?? [])
      if (proposal.status === 'rejected' && proposal.count.id !== proposal.employeeCountId)
        superseded.add(proposal.count.id);
  }
  for (const request of state.requests)
    if (
      request.type === 'difference' &&
      request.status === 'rejected' &&
      !request.supplySurplus &&
      request.referenceId
    )
      superseded.add(request.referenceId);

  for (const count of counts)
    if (count.revisesId && !superseded.has(count.id)) superseded.add(count.revisesId);

  return counts
    .filter((count) => !superseded.has(count.id))
    .map((count) =>
      Object.keys(count.items).some((article) => article.startsWith('supply:'))
        ? { ...count, supplyObservations: effectiveSupplyObservations(state, count) }
        : count,
    );
}
