import { assert } from './engine.ts';
import type { Shift, State } from './types.ts';
import { v4Note, type V4Context } from './v4-runtime.ts';

/** Lo que impide que un admin cierre un turno en ausencia de su cajero. */
export function absentClosingBlocker(state: State, shift: Shift, actorId: string): string | undefined {
  if (shift.status !== 'open') return 'Solo se cierra en ausencia un turno abierto.';
  if (shift.absentClosing) return 'Este turno ya se está cerrando en ausencia de su cajero.';
  if (shift.cashierId === actorId) return 'Es tu propio turno. Ciérralo con el cierre normal.';
  if (shift.closingCountId || shift.closingReview || shift.closingFlow)
    return 'Su cajero ya envió el cierre. Revísalo en Revisiones.';
  if (state.settings[0].auditId || state.settings[0].auditRequest?.shiftId === shift.id)
    return 'Hay un arqueo en curso. Termínalo antes de cerrar en ausencia.';
  return undefined;
}

/**
 * Un admin toma el cierre de un turno abierto cuyo cajero no está.
 * El turno sigue a nombre de su cajero, pero desde ahora solo ese admin maneja la caja:
 * las ventas quedan en pausa y el cierre sigue el conteo normal desde el usuario del admin.
 */
export function startAbsentClosing(ctx: V4Context) {
  const { state, command, actor, at } = ctx;
  const p = command.payload as Record<string, unknown>;
  assert(actor.role === 'admin', 'Solo un administrador puede cerrar un turno en ausencia.', 'FORBIDDEN');
  const notes = v4Note(p.notes);
  const countedBy = v4Note(p.countedBy);
  const shift = state.shifts.find((item) => item.id === p.shiftId);
  assert(shift, 'Turno no encontrado.');
  const blocker = absentClosingBlocker(state, shift, actor.id);
  assert(!blocker, blocker ?? '');
  shift.absentClosing = { at, by: actor.id, notes, countedBy };
  if (state.settings[0].v4Enabled) shift.v4ClosingStarted = true;
  return {
    referenceId: shift.id,
    message: 'Tomaste el cierre del turno. Ventas en pausa. Sigue con «Cerrar y contar caja».',
  };
}
