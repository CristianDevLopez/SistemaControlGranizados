import { isShiftCashier } from './access.ts';
import { archivedRequest } from './closing-archive.ts';
import { findOpening } from './opening-void.ts';
import type { Actor, Request, State } from './types.ts';

// AC-10: quien pidió algo por error lo retira mientras está pendiente, y después pide lo correcto.
// Retirar tiene el mismo efecto que un rechazo (lo pedido no pasa), así que se guarda como rechazada
// con `withdrawnAt`: el inventario, la plata y el cierre siguen el mismo camino ya probado.

export const WITHDRAWABLE_REQUESTS: Request['type'][] = ['damage', 'void', 'payment_change', 'opening_void'];

export const WITHDRAWN_NOTE = 'Retirada por quien la pidió.';

/** El turno al que pertenece la solicitud. */
export function requestShiftId(state: State, request: Request) {
  if (request.type === 'void' || request.type === 'payment_change')
    return state.orders.find((order) => order.id === request.referenceId)?.shiftId;
  if (request.type === 'opening_void' && request.openingVoid)
    return findOpening(state, request.openingVoid.kind, request.openingVoid.openingId)?.shiftId;
  return request.referenceId;
}

/** El cajero la retira antes de entregar el cierre de ese turno; un admin, mientras siga pendiente. */
export function withdrawBlock(state: State, actor: Actor, request: Request): string | undefined {
  if (request.status !== 'pending' || archivedRequest(state, request)) return 'La solicitud ya se decidió.';
  if (!WITHDRAWABLE_REQUESTS.includes(request.type)) return 'Esta solicitud no se puede retirar.';
  if (request.by !== actor.id) return 'Solo quien hizo la solicitud puede retirarla.';
  if (actor.role === 'admin') return;
  const shift = state.shifts.find((item) => item.id === requestShiftId(state, request));
  if (shift?.status !== 'open' || !isShiftCashier(actor, shift))
    return 'El turno ya se cerró: ahora la decide un administrador.';
}

/** Para mostrar: «Retirada» en vez de «Rechazado». */
export const requestStatus = (request: Pick<Request, 'status' | 'withdrawnAt'>) =>
  request.withdrawnAt ? 'withdrawn' : request.status;
