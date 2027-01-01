import { COLLECTIONS, type Collection, type State } from '../domain/types.ts';

export type RawDelta = {
  revision: number;
  changes?: Partial<Record<Collection, unknown[]>>;
  deleted?: { collection: string; id: string }[];
};

export type RawSnapshot = { state: State; revision: number };

export const RAW_CACHE_MAX_LOCALS = 4;
/** Vistas parciales, y preferencia por una lectura acotada frente a copiar el estado completo. */
export const RAW_CACHE_TTL_MS = 60_000;
/**
 * Inactividad tras la que se descarta el estado completo. Antes de cada uso se consulta la revisión y
 * se aplican solo los cambios, así que una copia sin uso reciente sigue siendo una base válida.
 * No sirve para la vista compacta de empleados, cuyos totales dependen de la hora en que se leyó.
 */
export const RAW_CACHE_FULL_TTL_MS = 10 * 60_000;

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Las filas internas son de solo lectura. Las colecciones intactas se comparten entre revisiones. */
export function applyRawDelta(snapshot: RawSnapshot, delta: RawDelta): RawSnapshot {
  const state = { ...snapshot.state };
  for (const collection of COLLECTIONS) {
    const incoming = delta.changes?.[collection] ?? [];
    const deleted = new Set(
      (delta.deleted ?? []).filter((item) => item.collection === collection).map((item) => item.id),
    );
    if (!incoming.length && !deleted.size) continue;
    const rows = new Map((state[collection] ?? []).map((row) => [row.id, row]));
    for (const id of deleted) rows.delete(id);
    // Un commit puede reutilizar objetos del llamador. Aislar solo las filas que ingresan.
    for (const row of copy(incoming)) {
      if (!row || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') continue;
      rows.set((row as { id: string }).id, row as never);
    }
    state[collection] = [...rows.values()] as never;
  }
  return { state, revision: delta.revision };
}

export function changedIds(delta: RawDelta): Record<Collection, string[]> {
  const result = Object.fromEntries(COLLECTIONS.map((collection) => [collection, [] as string[]])) as Record<
    Collection,
    string[]
  >;
  for (const collection of COLLECTIONS) {
    const ids = (delta.changes?.[collection] ?? [])
      .map((row) => (row && typeof row === 'object' ? (row as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string');
    result[collection] = [...new Set(ids)];
  }
  for (const deletion of delta.deleted ?? []) {
    if ((COLLECTIONS as readonly string[]).includes(deletion.collection)) {
      const collection = deletion.collection as Collection;
      if (!result[collection].includes(deletion.id)) result[collection].push(deletion.id);
    }
  }
  return result;
}

export type RawCacheEntry = {
  snapshot?: RawSnapshot;
  loadedAt: number;
  touchedAt: number;
  generation: number;
  inflight?: Promise<RawSnapshot>;
};

/**
 * Caché privada por proceso y local. Nunca guarda perfiles, permisos ni proyecciones.
 * El backend le entrega las respuestas de la base y copia el estado al exponerlo en
 * load, enrich o enrichChanged. No modificar los resultados de peek ni de resolve.
 */
export class RawCacheStore {
  private readonly entries = new Map<string, RawCacheEntry>();
  private readonly generations = new Map<string, number>();

  peek(key: string): RawCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry) entry.touchedAt = Date.now();
    return entry;
  }

  invalidate(key: string) {
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.entries.delete(key);
  }

  update(key: string, snapshot: RawSnapshot): boolean {
    const current = this.entries.get(key);
    if (!current?.snapshot || current.inflight) {
      if (current?.inflight) this.invalidate(key);
      return false;
    }
    const now = Date.now();
    this.entries.set(key, {
      snapshot,
      loadedAt: now,
      touchedAt: now,
      generation: this.generations.get(key) ?? current.generation,
    });
    this.evict(key);
    return true;
  }

  async resolve(key: string, loader: (previous?: RawSnapshot) => Promise<RawSnapshot>): Promise<RawSnapshot> {
    const current = this.entries.get(key);
    if (current?.inflight) return current.inflight;
    const generation = this.generations.get(key) ?? 0;
    const promise = loader(current?.snapshot).then((snapshot) => {
      if ((this.generations.get(key) ?? 0) === generation) {
        const now = Date.now();
        this.entries.set(key, { snapshot, loadedAt: now, touchedAt: now, generation });
        this.evict(key);
      }
      return snapshot;
    });
    this.entries.set(key, {
      ...(current ?? { loadedAt: 0, touchedAt: Date.now(), generation }),
      generation,
      inflight: promise,
    });
    try {
      return await promise;
    } finally {
      const entry = this.entries.get(key);
      if (entry?.inflight === promise) {
        entry.inflight = undefined;
        entry.touchedAt = Date.now();
      }
    }
  }

  private evict(keep: string) {
    while (this.entries.size > RAW_CACHE_MAX_LOCALS) {
      const candidate = [...this.entries.entries()]
        .filter(([key]) => key !== keep)
        .sort(([, a], [, b]) => a.touchedAt - b.touchedAt)[0];
      if (!candidate) return;
      this.invalidate(candidate[0]);
    }
  }
}

export const createRawCacheStore = () => new RawCacheStore();
