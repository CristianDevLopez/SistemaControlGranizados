import { assert } from './engine.ts';
import type { Shift, State } from './types.ts';
import { v4Note, type V4Context } from './v4-runtime.ts';

/** Lo que impide anular un turno: ya tiene ventas, plata, inventario o cierre. */
export function shiftCancelBlocker(state: State, shift: Shift): string | undefined {
  if (!['requested', 'open'].includes(shift.status)) return 'Solo se anula un turno solicitado o abierto.';
  const id = shift.id;
  if (
    shift.closingCountId ||
    shift.blindClosing ||
    shift.closingReview ||
    shift.v4ClosingStarted ||
    shift.closingFlow
  )
    return 'El turno ya empezó el cierre. Ciérralo con el conteo normal.';
  if (
    shift.blindOpening?.status === 'audit' ||
    shift.blindOpening?.audit ||
    shift.blindOpening?.scheduledAuditReviewId ||
    state.settings[0].auditRequest?.shiftId === id
  )
    return 'El turno tiene un arqueo en curso. Termínalo antes de anular el turno.';
  if (
    shift.openingInventoryReview ||
    Object.keys(shift.openingAuthorization?.inventoryAdjustments ?? {}).length ||
    state.counts.some((count) => count.shiftId === id && count.kind !== 'opening') ||
    state.orders.some((order) => order.shiftId === id) ||
    state.payments.some((payment) => payment.shiftId === id) ||
    state.expenses.some((expense) => expense.shiftId === id) ||
    state.transfers.some(
      (transfer) =>
        transfer.shiftId === id ||
        transfer.executionShiftId === id ||
        transfer.from === 'cash:' + id ||
        transfer.to === 'cash:' + id,
    ) ||
    state.bags.some((bag) => bag.shiftId === id) ||
    state.packages.some((pack) => pack.shiftId === id) ||
    state.requests.some((request) => request.referenceId === id)
  )
    return 'El turno ya tiene ventas, gastos o movimientos de inventario. Ciérralo con el conteo normal.';
  return undefined;
}

/**
 * Un solo admin anula un turno solicitado o abierto que todavía no tiene movimientos.
 * Queda como si nunca se hubiera autorizado: sus conteos de apertura no cuentan y la
 * devolución de efectivo asignada pasa al siguiente turno.
 */
export function cancelShift(ctx: V4Context) {
  const { state, command, actor, at } = ctx;
  const p = command.payload as Record<string, unknown>;
  assert(actor.role === 'admin', 'Solo un administrador puede anular un turno.', 'FORBIDDEN');
  const notes = v4Note(p.notes);
  const shift = state.shifts.find((item) => item.id === p.shiftId);
  assert(shift, 'Turno no encontrado.');
  const blocker = shiftCancelBlocker(state, shift);
  assert(!blocker, blocker ?? '');
  const wasOpen = shift.status === 'open';
  const countIds = state.counts.filter((count) => count.shiftId === shift.id).map((count) => count.id);
  // Los conteos originales son inmutables. Se excluyen al consultar las lecturas.
  for (const transfer of state.transfers)
    if (transfer.cancellation?.appliedToShiftId === shift.id) delete transfer.cancellation.appliedToShiftId;
  shift.status = 'rejected';
  shift.rejectionNotes = 'Turno anulado: ' + notes;
  shift.cancellation = { at, by: actor.id, notes, wasOpen, countIds };
  return {
    referenceId: shift.id,
    message: 'Turno anulado. Ya se puede abrir otro turno.',
  };
}
