import { isShiftCashier } from '../domain/access.ts';
import { operatingShift } from '../domain/employee-view.ts';
import type { Snapshot } from '../domain/types.ts';

// Cada cuánto consulta cambios un equipo con la app visible. Al volver a la app, al recuperar la
// conexión, después de cada operación y al tocar la pantalla tras un rato quieto se consulta de una vez.
export const SYNC_FAST_MS = 5_000;
export const SYNC_NORMAL_MS = 15_000;
export const SYNC_IDLE_MS = 30_000;
export const SYNC_CLOSED_MS = 60_000;
/** Un minuto rápido después de abrir la app, de una operación propia o de recibir cambios. */
export const RECENT_ACTIVITY_MS = 60_000;
/** Diez minutos sin tocar la pantalla dejan el equipo en reposo. */
export const IDLE_AFTER_MS = 10 * 60_000;
/** Si apoyo envió pedidos a esta caja en la última media hora, pueden llegar más. */
export const HELPER_ORDERS_MS = 30 * 60_000;

export interface SyncPace {
  now: number;
  /** Apertura de la app, operación propia o cambios recibidos. */
  lastActivity: number;
  /** Último toque, tecla o regreso a la app. */
  lastInteraction: number;
  /** Operaciones o fotos por subir, o un reintento tras un error. */
  pendingWork: boolean;
  snapshot: Snapshot | null;
}

/** Espera hasta la próxima consulta automática. */
export function syncInterval({ now, lastActivity, lastInteraction, pendingWork, snapshot }: SyncPace) {
  if (pendingWork || now - lastActivity < RECENT_ACTIVITY_MS || helperOrdersActive(snapshot, now))
    return SYNC_FAST_MS;
  if (now - lastInteraction < IDLE_AFTER_MS) return SYNC_NORMAL_MS;
  return snapshot && operatingShift(snapshot.state) ? SYNC_IDLE_MS : SYNC_CLOSED_MS;
}

/** La caja del turno tiene pedidos recientes de otra persona, como los que envía apoyo. */
export function helperOrdersActive(snapshot: Snapshot | null, now: number) {
  if (!snapshot) return false;
  const { actor, state } = snapshot;
  const register = new Set(
    state.shifts
      .filter((shift) => shift.status === 'open' && isShiftCashier(actor, shift))
      .map((shift) => shift.id),
  );
  return (
    register.size > 0 &&
    state.orders.some(
      (order) =>
        register.has(order.shiftId) &&
        order.sellerId !== actor.id &&
        now - Date.parse(order.createdAt) < HELPER_ORDERS_MS,
    )
  );
}

/** Al tocar la pantalla de un equipo que lleva rato sin consultar, se consulta de una vez. */
export function syncOnInteraction(sinceSync: number) {
  return sinceSync >= SYNC_NORMAL_MS;
}
