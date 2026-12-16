import type { Count, Request, Shift, State } from './types.ts';

export function inRehearsalPeriod(state: State, at: string): boolean {
  const cutoff = state.settings[0].rehearsalBaseline;
  return !!cutoff && Date.parse(at) < Date.parse(cutoff.at);
}

export function rehearsalShift(state: State, shift: Shift): boolean {
  return (
    shift.status !== 'open' && inRehearsalPeriod(state, shift.closedAt ?? shift.openedAt ?? shift.requestedAt)
  );
}

export function shiftReviewPending(shift: Shift) {
  if (shift.status === 'rejected') return false;
  return (
    shift.status === 'requested' ||
    shift.v4Reviews?.at(-1)?.status === 'pending' ||
    shift.closingReview?.status === 'pending' ||
    shift.closingReview?.status === 'returned' ||
    shift.blindClosing?.status === 'recount' ||
    ['review', 'audit', 'authorized', 'recount'].includes(shift.blindOpening?.status ?? '')
  );
}

/**
 * Turno liquidado: cerrado y aprobado, sin devolución ni revisión pendiente. Mi cierre ya no lo
 * muestra y «Mis turnos» solo muestra su total, así que el empleado no necesita su detalle.
 * dexter_branch_read_staff_compact aplica el mismo criterio (o uno más estricto) en SQL.
 */
export function settledShift(shift: Shift) {
  return (
    shift.status === 'closed' &&
    shift.closingReview?.status === 'approved' &&
    !shift.closingFlow?.returned &&
    !shiftReviewPending(shift)
  );
}

export function hasPosteriorClosingReview(shift: Shift) {
  return (
    shift.closingReview?.posteriorReview === true ||
    !!shift.v4Reviews?.some((review) => review.posterior && review.status !== 'rejected')
  );
}

export function archivedShiftReview(state: State, shift: Shift) {
  return !!shift.closingArchive || (!shiftReviewPending(shift) && rehearsalShift(state, shift));
}

export function archivedRequest(state: State, request: Request): boolean {
  if (request.status !== 'pending') return inRehearsalPeriod(state, request.at);
  // Las revisiones del cierre archivado conservan su bloqueo definitivo.
  let shiftId;
  if (request.type === 'shift_explanation') shiftId = request.referenceId;
  else if (request.type === 'payment_change')
    shiftId = state.orders.find((item) => item.id === request.referenceId)?.shiftId;
  else if (request.type === 'difference')
    shiftId = state.counts.find(
      (item) => item.id === request.referenceId && item.kind === 'closing',
    )?.shiftId;
  return !!shiftId && state.shifts.some((shift) => shift.id === shiftId && !!shift.closingArchive);
}

export function closingArchive(state: State, count: Count) {
  return count.kind === 'closing'
    ? state.shifts.find((shift) => shift.id === count.shiftId)?.closingArchive
    : undefined;
}

export function visibleCounts(state: State, includeArchived = false): Count[] {
  return state.counts.filter(
    (count) =>
      includeArchived ||
      (!closingArchive(state, count) && (count.kind === 'receipt' || !inRehearsalPeriod(state, count.at))),
  );
}
