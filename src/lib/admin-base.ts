import { COLLECTIONS, type Snapshot, type State } from '../domain/types.ts';
import { db as appDatabase, type DexterDB } from './db.ts';
import { mergeSnapshot, type DeltaSnapshot, type UnchangedSnapshot } from './incremental-sync.ts';

/**
 * Última copia del local confirmada por el servidor para un administrador. Al abrir la app permite
 * pedir solo los cambios en vez de todo el historial. No incluye perfiles, equipos, accesos ni
 * privilegios: siempre llegan del servidor. Tampoco incluye operaciones pendientes.
 */
export interface AdminBase {
  userId: string;
  branchId: string;
  /** Versión de la app que la guardó. Otra versión descarga todo. */
  build: string;
  /** Última descarga completa. Los cambios aplicados después no prolongan su vigencia. */
  fullAt: number;
  revision: number;
  state: Partial<State>;
}
export const ADMIN_BASE_KEY = 'admin-base';
export const ADMIN_BASE_TTL_MS = 24 * 60 * 60_000;
/** Reescribir el historial en cada cambio es costoso; una copia algo anterior también sirve. */
export const ADMIN_BASE_WRITE_MS = 5 * 60_000;
// En producción es la ruta del archivo compilado, que cambia con su contenido.
const BUILD = import.meta.url;

export async function clearAdminBase(database: DexterDB = appDatabase) {
  await database.meta.delete(ADMIN_BASE_KEY);
}

/** Guarda la copia si corresponde. Nunca en un navegador registrado como caja del local. */
export async function saveAdminBase(
  { actor, revision, state }: Snapshot,
  fullAt: number,
  database: DexterDB = appDatabase,
) {
  if (actor.role !== 'admin' || !actor.branchId || actor.registerAuthorizedBy) return false;
  const value: AdminBase = {
    userId: actor.id,
    branchId: actor.branchId,
    build: BUILD,
    fullAt,
    revision,
    state: Object.fromEntries(COLLECTIONS.map((key) => [key, state[key]])),
  };
  return database.transaction('rw', database.meta, async () => {
    if ((await database.meta.get('local-register'))?.value) {
      await database.meta.delete(ADMIN_BASE_KEY);
      return false;
    }
    await database.meta.put({ key: ADMIN_BASE_KEY, value });
    return true;
  });
}

/** Copia vigente de esa persona. La borra si venció, es de otra persona u otra versión de la app. */
export async function readAdminBase(
  userId: string | undefined,
  now = Date.now(),
  database: DexterDB = appDatabase,
): Promise<AdminBase | undefined> {
  const base = (await database.meta.get(ADMIN_BASE_KEY))?.value as AdminBase | undefined;
  if (!base) return;
  const age = now - base.fullAt;
  if (
    base.userId === userId &&
    base.build === BUILD &&
    age >= 0 &&
    age < ADMIN_BASE_TTL_MS &&
    !(await database.meta.get('local-register'))?.value
  )
    return base;
  await clearAdminBase(database);
}

/**
 * Primera consulta al abrir. Pide desde la revisión anterior a la guardada: así la respuesta siempre
 * trae cambios y, con ellos, la persona, los perfiles, los equipos y los accesos actuales.
 * Ante cualquier diferencia descarta la copia y descarga todo.
 */
export async function startFromAdminBase(
  base: AdminBase | undefined,
  requestChanges: (since: number) => Promise<DeltaSnapshot | Snapshot | UnchangedSnapshot>,
  requestAll: () => Promise<Snapshot | UnchangedSnapshot>,
  discard: () => Promise<void>,
): Promise<{ result: Snapshot | UnchangedSnapshot; fullAt?: number }> {
  if (!base || base.revision < 1) return { result: await requestAll() };
  let response: Awaited<ReturnType<typeof requestChanges>>;
  try {
    response = await requestChanges(base.revision - 1);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403) await discard();
    throw error;
  }
  if ('delta' in response) {
    try {
      const saved = {
        actor: { id: base.userId, role: 'admin', branchId: base.branchId },
        revision: base.revision,
        state: base.state,
      } as Snapshot;
      return { result: mergeSnapshot(saved, response), fullAt: base.fullAt };
    } catch {
      // Cambió el rol o el local, o la copia no corresponde a este servidor.
    }
  }
  await discard();
  return { result: await requestAll() };
}
