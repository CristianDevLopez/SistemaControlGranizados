import type { Count, State } from './types.ts';
/** Todos los intentos y revisiones pertenecen al mismo proceso físico. */
export function countProcessIds(state: State, count: Count): Set<string> {
  const ids = new Set([count.id, ...(count.revisesId ? [count.revisesId] : [])]);
  const shift = state.shifts.find((s) => s.id === count.shiftId);
  const groups = [
    shift?.blindOpening?.countIds,
    shift?.blindOpening?.auditCountIds,
    shift?.blindClosing?.countIds,
    shift?.v5GlobalCountIds,
  ].filter(Boolean) as string[][];
  if (shift?.openingCountId && groups.some((g) => g.includes(count.id))) {
    groups.push([
      shift.openingCountId,
      ...(shift.blindOpening?.countIds ?? []),
      ...(shift.blindOpening?.auditCountIds ?? []),
    ]);
  }
  let changed = true;
  while (changed) {
    changed = false;
    const add = (id: string) => {
      if (!ids.has(id)) {
        ids.add(id);
        changed = true;
      }
    };
    for (const group of groups) if (group.some((id) => ids.has(id))) group.forEach(add);
    for (const candidate of state.counts) {
      if (count.globalBatchId && candidate.globalBatchId === count.globalBatchId) add(candidate.id);
      if (candidate.revisesId && (ids.has(candidate.id) || ids.has(candidate.revisesId))) {
        add(candidate.id);
        add(candidate.revisesId);
      }
    }
  }
  return ids;
}
