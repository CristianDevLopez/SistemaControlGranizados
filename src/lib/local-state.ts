import { employeeView } from '../domain/employee-view.ts';
import { applyCommand, syncOrderId } from '../domain/engine.ts';
import type { Snapshot } from '../domain/types.ts';
import {
  awaitsSync,
  belongsToBranch,
  db,
  isFinalRejection,
  retryLegacyDatabaseConflicts,
  syncBlocker,
  type DexterDB,
  type OutboxEntry,
} from './db.ts';

/**
 * Copia que ve el equipo: el estado confirmado por el servidor con las operaciones optimistas de la
 * cola aplicadas encima. De paso ordena la cola: borra lo confirmado y marca los conflictos
 * conciliados, rechazados o de los que depende otra operación.
 */
export async function withPendingOperations(result: Snapshot, database: DexterDB = db): Promise<Snapshot> {
  const entries = (await database.outbox.toArray())
    .filter((x) => belongsToBranch(x, result))
    .sort((a, b) => a.sequence - b.sequence);
  const queued = await retryLegacyDatabaseConflicts(entries, result.state, database);
  let state = result.state;
  const unresolved: OutboxEntry[] = [];
  const orderConflicts = new Map<string, { id: string; through: number }>();
  for (const entry of queued) {
    if (entry.status === 'acknowledged') {
      await database.outbox.delete(entry.id);
      continue;
    }
    const orderId = syncOrderId(entry.command);
    if (entry.status === 'reconciled' && orderId && entry.reconciledThrough !== undefined)
      orderConflicts.set(orderId, { id: entry.id, through: entry.reconciledThrough });
    if (entry.status === 'conflict') {
      const review = result.state.requests.find((r) => r.type === 'sync' && r.id === entry.id);
      if ((review && review.status !== 'pending') || result.state.resolvedSyncIds?.includes(entry.id)) {
        const through = queued.at(-1)!.sequence;
        if (orderId) orderConflicts.set(orderId, { id: entry.id, through });
        await database.outbox.update(entry.id, { status: 'reconciled', reconciledThrough: through });
        continue;
      }
      if (!review && isFinalRejection(entry)) {
        await database.outbox.update(entry.id, { status: 'rejected' });
        continue;
      }
      if (!entry.reviewRecorded && (review || result.state.pendingSyncReviewIds?.includes(entry.id))) {
        await database.outbox.update(entry.id, { reviewRecorded: true });
        entry.reviewRecorded = true;
      }
      if (orderId) orderConflicts.set(orderId, { id: entry.id, through: Infinity });
    }
    if (entry.status === 'pending' && orderId) {
      const conflict = orderConflicts.get(orderId);
      if (conflict && entry.sequence <= conflict.through && !entry.dependsOnConflict) {
        await database.outbox.update(entry.id, { dependsOnConflict: conflict.id });
        entry.dependsOnConflict = conflict.id;
      }
    }
    if (awaitsSync(entry) && (entry.status === 'conflict' || syncBlocker(entry, unresolved))) {
      unresolved.push(entry);
      if (orderId) continue;
    }
    if (!entry.optimistic || !awaitsSync(entry) || entry.dependsOnConflict) continue;
    try {
      state = applyCommand(
        state,
        entry.command,
        { ...result.actor, online: entry.command.payload.offline !== true },
        new Date().toISOString(),
        undefined,
        { employeePreview: true },
      ).state;
    } catch {
      /* The raw operation stays available in the incident queue. */
    }
  }
  return { ...result, state: result.actor.role === 'admin' ? state : employeeView(state, result.actor) };
}

/**
 * Muestra una copia calculada desde la cola solo si mientras se calculaba no se registró ninguna
 * operación local. Si se registró una, la copia calculada no la incluye y reemplazaría a la que sí la
 * muestra: el pedido se vería sin el último cambio y la siguiente edición saldría con una versión
 * vieja, que el servidor rechaza. Entonces se calcula de nuevo. Revisar el contador y mostrar
 * ocurren en el mismo paso, sin esperas entre ellos.
 */
export async function showSettled<T>(
  writes: () => number,
  build: () => Promise<T>,
  show: (value: T) => void,
): Promise<T> {
  for (;;) {
    const before = writes();
    const value = await build();
    if (writes() === before) {
      show(value);
      return value;
    }
  }
}
