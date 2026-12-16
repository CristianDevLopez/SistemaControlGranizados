import { COLLECTIONS, type Snapshot, type State } from '../domain/types.ts';
import type { Access, Branch } from '../domain/platform.ts';
/** Respuesta de una consulta sin cambios desde la revisión enviada. */
export interface UnchangedSnapshot {
  unchanged: true;
  serverAt: string;
  revision: number;
  /** Huella de local, accesos y persona. Si el cliente la envía y coincide, se omiten los tres. */
  accessTag?: string;
  actor?: Snapshot['actor'];
  access?: Access;
  branch?: Branch;
}
/**
 * Aplica una respuesta sin cambios. Con persona distinta hay que volver a consultar. Sin persona, el
 * servidor confirmó la huella enviada y todo sigue igual. Un servidor anterior no envía huella: el
 * cliente deja de enviarla y recibe todo como antes.
 */
export function settleUnchanged(
  current: Snapshot,
  result: UnchangedSnapshot,
  tag: string | undefined,
): { reload: true } | { reload: false; snapshot: Snapshot; tag: string | undefined } {
  const actor = result.actor;
  if (
    actor &&
    (actor.id !== current.actor.id ||
      actor.role !== current.actor.role ||
      actor.branchId !== current.actor.branchId)
  )
    return { reload: true };
  return {
    reload: false,
    snapshot: result.access ? { ...current, access: result.access, branch: result.branch } : current,
    tag: actor ? result.accessTag : tag,
  };
}
export type DeltaSnapshot = Omit<Snapshot, 'state'> & {
  delta: true;
  changes: Partial<Pick<State, (typeof COLLECTIONS)[number]>>;
  visibleIds?: Record<string, string[]>;
  removed?: { collection: string; id: string }[];
  projections: Record<string, unknown>;
};
export function mergeSnapshot(base: Snapshot, delta: DeltaSnapshot): Snapshot {
  if (
    base.actor.id !== delta.actor.id ||
    base.actor.role !== delta.actor.role ||
    base.actor.branchId !== delta.actor.branchId ||
    delta.revision < base.revision
  )
    throw new Error('La vista cambió. Es necesario volver a consultar.');
  const state = { ...delta.projections } as unknown as State;
  for (const key of COLLECTIONS) {
    const visible = new Set(delta.visibleIds?.[key] ?? base.state[key].map((item) => item.id));
    for (const item of delta.removed ?? []) if (item.collection === key) visible.delete(item.id);
    const records = new Map(
      base.state[key].filter((item) => visible.has(item.id)).map((item) => [item.id, item]),
    );
    for (const item of delta.changes[key] ?? []) records.set(item.id, item);
    if (delta.visibleIds?.[key]?.some((id) => !records.has(id)))
      throw new Error('Faltan registros para reconstruir la vista.');
    Object.assign(state, {
      [key]: delta.visibleIds?.[key]
        ? delta.visibleIds[key].map((id) => records.get(id)!)
        : [...records.values()],
    });
  }
  const {
    delta: _delta,
    changes: _changes,
    visibleIds: _visibleIds,
    removed: _removed,
    projections: _projections,
    ...metadata
  } = delta;
  return { ...metadata, state };
}
