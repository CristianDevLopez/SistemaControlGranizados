import {
  mergeSnapshot,
  settleUnchanged,
  type DeltaSnapshot,
  type UnchangedSnapshot,
} from './incremental-sync.ts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { applyCommand, syncOrderId } from '../domain/engine.ts';
import { orderSyncIntent } from '../domain/sync-reconciliation.ts';
import { employeeView, operatingShift } from '../domain/employee-view.ts';
import {
  type Actor,
  type Command,
  type CommandType,
  type Result,
  type Role,
  type Snapshot,
} from '../domain/types.ts';
import { isReadOnlyView, rolePreview } from '../domain/views.ts';
import {
  commandPermission,
  hasPermission,
  isCustomerOrderCommand,
  isOrderAssistant,
} from '../domain/access.ts';
import {
  api,
  ApiError,
  previewReadOnlyMessage,
  sendCommands,
  setPreviewRole,
  snapshot,
  supabase,
  testGateway,
  ensureBranch,
  saveDeviceCredential,
  session,
  getActiveBranch,
  setActiveBranch,
  logout,
  registerHasPending,
} from './api.ts';
import {
  db,
  getMeta,
  setMeta,
  belongsToBranch,
  awaitsSync,
  isFinalRejection,
  syncBlocker,
  syncReviewDependency,
  retryLegacyDatabaseConflicts,
  offlineSnapshot,
  type DeviceCredential,
  type OfflineAuthorizer,
  type OutboxEntry,
} from './db.ts';
import { decryptPermit, pinHash, randomToken, constantEqual } from '../server/crypto.ts';
import { compressPhoto } from './photos.ts';
import { photoBlob } from './db.ts';
import { showSettled, withPendingOperations } from './local-state.ts';
import {
  ADMIN_BASE_WRITE_MS,
  clearAdminBase,
  readAdminBase,
  saveAdminBase,
  startFromAdminBase,
} from './admin-base.ts';
import { SYNC_FAST_MS, syncInterval, syncOnInteraction } from './sync-schedule.ts';

interface AppContext {
  data: Snapshot | null;
  sessionActor: Actor | null;
  viewRole: Role | null;
  previewing: boolean;
  changeView: (role: Role | null) => boolean;
  switchBranch: (branchId: string) => Promise<void>;
  online: boolean;
  reconnecting: boolean;
  pending: OutboxEntry[];
  rejected: OutboxEntry[];
  photosPending: number;
  syncing: boolean;
  lastSync: string | null;
  error: string | null;
  load: () => Promise<void>;
  run: (
    type: CommandType,
    payload?: Record<string, unknown>,
    options?: { onlineOnly?: boolean; at?: string },
  ) => Promise<Result>;
  sync: () => Promise<void>;
  installUpdate: (activate: () => Promise<void>) => Promise<void>;
  photo: (file: File, options?: { requireUpload?: boolean }) => Promise<string>;
  unlockOffline: (pin: string) => Promise<boolean>;
  authorizeOffline: (shiftId: string, pin: string, permitId: string) => Promise<Result>;
  leave: () => Promise<void>;
  reset: () => void;
  toast: (message: string) => void;
}
const Context = createContext<AppContext | null>(null);
const offlineMessage = 'Sin conexión a internet. Los registros guardados se conservan en este equipo.';
export function useApp() {
  const value = useContext(Context);
  if (!value) throw new Error('AppProvider missing');
  return value;
}
const ONLINE_TYPES = new Set<CommandType>([
  'v4',
  'withdraw_request',
  'record_paper',
  'send_order',
  'save_flavor',
  'save_size',
  'change_access',
  'resolve_change',
  'set_approval_requirement',
  'configure',
  'initialize_stock',
  'save_promotion',
  'issue_coupon',
  'save_goal',
  'save_location',
  'create_shipment',
  'approve_expense',
  'resolve_request',
  'approve_payout',
  'profit_distribution',
  'payroll',
  'request_transfer',
  'execute_transfer',
  'confirm_transfer',
  'cancel_transfer',
  'request_courtesy_excess',
  'start_audit',
  'finish_audit',
  'adjust_count_inventory',
  'correct_inventory',
  'save_supply',
  'open_supply',
  'approve_closing',
  'submit_closing',
  'return_closing',
  'respond_closing',
  'record_employee_recovery',
  'submit_blind_count',
  'submit_blind_opening_audit',
  'review_blind_opening',
  'request_payment_change',
  'review_shift',
  'answer_shift_review',
  'archive_rehearsal',
]);
export function AppProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Snapshot | null>(null),
    [online, setOnline] = useState(navigator.onLine),
    [reconnecting, setReconnecting] = useState(false),
    [outbox, setOutbox] = useState<OutboxEntry[]>([]),
    [syncing, setSyncing] = useState(false),
    [lastSync, setLastSync] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState('');
  const [photosPending, setPhotosPending] = useState(0);
  const pending = useMemo(() => outbox.filter(awaitsSync), [outbox]);
  const rejected = useMemo(() => outbox.filter((entry) => entry.status === 'rejected'), [outbox]);
  const [viewRole, setViewRole] = useState<Role | null>(null);
  const preview = useRef<Role | null>(null);
  const current = useRef<Snapshot | null>(null),
    syncLock = useRef(false),
    syncReviewChecked = useRef(''),
    syncDone = useRef<Promise<void>>(Promise.resolve()),
    commandLock = useRef<Promise<unknown>>(Promise.resolve()),
    live = useRef(true),
    recentResults = useRef(new Map<string, Result>()),
    localWrites = useRef(0),
    // Huella del local, accesos y persona que el servidor confirmó en la última consulta sin cambios.
    accessTag = useRef<string | undefined>(undefined),
    // Ritmo de las consultas automáticas (ver sync-schedule.ts). El tiempo desde la última consulta
    // se cuenta por pulsos del temporizador y no con el reloj, que puede estar detenido o saltar.
    sinceSync = useRef(0),
    lastActivity = useRef(Date.now()),
    lastInteraction = useRef(Date.now()),
    pendingWork = useRef(false),
    // Operaciones registradas en la cola por este equipo. Una sincronización que calculó su copia
    // antes de la última no la muestra (ver showSettled).
    outboxWrites = useRef(0);
  const switchingBranch = useRef(false);
  const installingUpdate = useRef(false);
  const retry = useRef({ failures: 0, after: 0 });
  const resetRetry = useCallback(() => {
    retry.current = { failures: 0, after: 0 };
    setReconnecting(false);
  }, []);
  const markOffline = useCallback(() => {
    setOnline(false);
    setReconnecting(false);
    setError(offlineMessage);
  }, []);
  const handleSyncError = useCallback(
    (error: unknown) => {
      const temporary =
        error instanceof ApiError &&
        (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);
      if (!navigator.onLine) {
        markOffline();
        return;
      }
      if (temporary || !(error instanceof ApiError)) {
        const failures = Math.min(retry.current.failures + 1, 6);
        const delay = Math.min(4_000 * 2 ** (failures - 1), 60_000);
        retry.current = { failures, after: Date.now() + delay + Math.random() * Math.min(delay / 5, 2_000) };
      }
      if (temporary) {
        setReconnecting(true);
        if (retry.current.failures < 2) return;
        setOnline(false);
        setError(
          'No se puede sincronizar con el servidor. Los registros se conservan y se reintentará automáticamente.',
        );
      } else if (error instanceof ApiError) {
        resetRetry();
        setError(error.message);
        if (
          error.status === 401 ||
          ['UNAUTHORIZED', 'FORBIDDEN', 'DEVICE_REQUIRED', 'DEVICE_REVOKED'].includes(error.code)
        )
          setOnline(false);
      } else {
        setError(
          'No se pudo actualizar la información. Los registros guardados se conservan en este equipo.',
        );
      }
    },
    [markOffline, resetRetry],
  );
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toast = useCallback((message: string) => {
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    setNotice(message);
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      if (live.current) setNotice('');
    }, 4500);
  }, []);
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    },
    [],
  );
  const confirmedSnapshot = useRef<Snapshot | null>(null);
  // Última descarga completa y última escritura de la copia de administrador (ver admin-base.ts).
  const fullAt = useRef(0),
    baseSaved = useRef({ fullAt: 0, at: 0 });
  // Reemplaza la copia en memoria y en pantalla en un solo paso, sin esperas.
  const show = useCallback((value: Snapshot) => {
    if (!value.actor.superAdmin) {
      preview.current = null;
      setPreviewRole(null);
      setViewRole(null);
    }
    current.current = value;
    setData(value);
  }, []);
  const persist = useCallback(async (value: Snapshot) => {
    const cached = offlineSnapshot(value);
    await setMeta('snapshot', cached);
    if (value.actor.branchId) await setMeta(`snapshot:${value.actor.branchId}:${value.actor.id}`, cached);
  }, []);
  const remember = useCallback(
    async (value: Snapshot) => {
      show(value);
      await persist(value);
    },
    [persist, show],
  );
  const reset = useCallback(() => {
    preview.current = null;
    setPreviewRole(null);
    setViewRole(null);
    current.current = null;
    confirmedSnapshot.current = null;
    baseSaved.current = { fullAt: 0, at: 0 };
    void clearAdminBase().catch(() => {});
    accessTag.current = undefined;
    setData(null);
    setOutbox([]);
    setPhotosPending(0);
    resetRetry();
  }, [resetRetry]);
  const leave = useCallback(async () => {
    const actor = current.current?.actor;
    if (!actor?.registerAuthorizedBy) {
      await logout();
      reset();
      return;
    }
    if (!online || !navigator.onLine) throw new Error('Conéctate para cambiar de cajero.');
    if (switchingBranch.current || localWrites.current || installingUpdate.current)
      throw new Error('Espera a que termine la operación en curso.');
    switchingBranch.current = true;
    try {
      await syncDone.current;
      if ((await session())?.user.id !== actor.id)
        throw new Error('La sesión de caja cambió. Vuelve a ingresar.');
      if (await registerHasPending(actor.deviceId))
        throw new Error('Sincroniza los registros y las fotos de esta caja antes del relevo.');
      // Cerrar sesión siempre cierra la sesión, aunque el turno siga abierto. El turno queda a nombre
      // de su cajero, que puede volver a entrar; un admin lo puede anular si nadie lo va a cerrar.
      try {
        await api('devices/register-signout', {});
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          !['DEVICE_REVOKED', 'USER_REVOKED', 'UNAUTHORIZED'].includes(error.code)
        )
          throw error;
      }
      await logout(true);
      reset();
    } finally {
      switchingBranch.current = false;
    }
  }, [online, reset]);
  const revokeCachedAccess = useCallback(
    async (error: unknown) => {
      const saved = current.current;
      if (
        !saved ||
        switchingBranch.current ||
        !(error instanceof ApiError) ||
        !['DEVICE_REVOKED', 'REGISTER_SESSION_REVOKED', 'USER_REVOKED', 'NO_BRANCHES'].includes(error.code)
      )
        return false;
      reset();
      setOnline(false);
      toast(error.message);
      const { id, branchId } = saved.actor;
      await db.transaction('rw', db.meta, async () => {
        const latest = await getMeta<Snapshot>('snapshot');
        if (latest?.actor.id === id && latest.actor.branchId === branchId) await db.meta.delete('snapshot');
        if (branchId) await db.meta.delete(`snapshot:${branchId}:${id}`);
      });
      return true;
    },
    [reset, toast],
  );
  const updatePending = useCallback(async () => {
    const all = await db.outbox.toArray();
    setOutbox(
      all
        .filter((x) => belongsToBranch(x, current.current) && (awaitsSync(x) || x.status === 'rejected'))
        .sort((a, b) => a.sequence - b.sequence),
    );
    const photos = (await db.photos.toArray()).filter(
      (p) => belongsToBranch(p, current.current) && p.status === 'pending',
    ).length;
    setPhotosPending(photos);
    pendingWork.current =
      photos > 0 || all.some((x) => belongsToBranch(x, current.current) && x.status === 'pending');
  }, []);
  const markContact = useCallback(() => {
    if (navigator.onLine) {
      setOnline(true);
      setError(null);
    } else markOffline();
  }, [markOffline]);
  // Al abrir la app, un administrador parte de su copia guardada y pide solo los cambios. Con
  // operaciones por enviar o conciliar descarga todo, porque pueden necesitar registros anteriores.
  const requestSnapshot = useCallback(async () => {
    const user = confirmedSnapshot.current ? undefined : (await session())?.user;
    const selection = user ? await getActiveBranch(user.id) : undefined;
    let base = user ? await readAdminBase(user.id).catch(() => undefined) : undefined;
    if (
      base &&
      (selection?.userId !== base.userId ||
        selection.id !== base.branchId ||
        (await db.outbox.where('actorId').equals(base.userId).toArray()).some(awaitsSync))
    )
      base = undefined;
    const started = await startFromAdminBase(
      base,
      (since) => api<DeltaSnapshot | Snapshot | UnchangedSnapshot>('sync?since=' + since),
      snapshot,
      () => clearAdminBase().catch(() => {}),
    );
    fullAt.current = started.fullAt ?? Date.now();
    return started.result;
  }, []);
  const saveBase = useCallback(async (value: Snapshot) => {
    const saved = baseSaved.current;
    if (
      preview.current ||
      confirmedSnapshot.current !== value ||
      (saved.fullAt === fullAt.current && Date.now() - saved.at < ADMIN_BASE_WRITE_MS)
    )
      return;
    baseSaved.current = { fullAt: fullAt.current, at: Date.now() };
    // Sin espacio en el navegador, la próxima apertura descarga todo.
    await saveAdminBase(value, fullAt.current).catch(() => {});
  }, []);
  const load = useCallback(
    async (received?: Snapshot) => {
      if (!received) await ensureBranch();
      const result = received ?? (await requestSnapshot());
      if ('unchanged' in result) return;
      // La huella describía la información anterior; la próxima consulta sin cambios trae la nueva.
      accessTag.current = undefined;
      // Datos nuevos: el equipo consulta seguido durante el minuto siguiente.
      lastActivity.current = Date.now();
      confirmedSnapshot.current = result;
      const value = await showSettled(
        () => outboxWrites.current,
        () => withPendingOperations(result),
        show,
      );
      await persist(value);
      void saveBase(result);
      const at = new Date().toISOString();
      setLastSync(at);
      await setMeta('lastSync', at);
      await updatePending();
      markContact();
      if (!received) resetRetry();
    },
    [markContact, persist, requestSnapshot, resetRetry, saveBase, show, updatePending],
  );
  const refresh = useCallback(
    async (full: boolean) => {
      const base = confirmedSnapshot.current;
      const tag = accessTag.current;
      const response = base
        ? await api<DeltaSnapshot | Snapshot | UnchangedSnapshot>(
            'sync?since=' + base.revision + (tag ? '&tag=' + encodeURIComponent(tag) : ''),
          )
        : await snapshot();
      let result: Awaited<ReturnType<typeof snapshot>>;
      if ('delta' in response) {
        try {
          result = mergeSnapshot(base!, response);
        } catch {
          result = await snapshot();
          fullAt.current = Date.now();
        }
      } else {
        result = response;
        if (!('unchanged' in result)) fullAt.current = Date.now();
      }
      if (!('unchanged' in result)) {
        await load(result);
        return;
      }
      if (current.current) {
        const settled = settleUnchanged(current.current, result, accessTag.current);
        if (settled.reload) {
          await load();
          return;
        }
        if (settled.snapshot !== current.current) {
          current.current = settled.snapshot;
          setData(current.current);
        }
        accessTag.current = settled.tag;
      }
      setLastSync(result.serverAt);
      markContact();
    },
    [load, markContact],
  );
  const sync = useCallback(
    async (manual = false) => {
      if (syncLock.current) {
        await syncDone.current;
        return;
      }
      if (
        switchingBranch.current ||
        !navigator.onLine ||
        !current.current ||
        (!manual && Date.now() < retry.current.after)
      )
        return;
      let finishSync!: () => void;
      syncDone.current = new Promise<void>((resolve) => {
        finishSync = resolve;
      });
      syncLock.current = true;
      sinceSync.current = 0;
      let hasPendingWork = false;
      try {
        const queued = async () =>
          (await db.outbox.toArray())
            .filter((x) => belongsToBranch(x, current.current))
            .sort((a, b) => a.sequence - b.sequence);
        let entries = await queued();
        const photos = (await db.photos.toArray()).filter(
          (x) => belongsToBranch(x, current.current) && x.status === 'pending',
        );
        hasPendingWork = entries.some((entry) => entry.status === 'pending') || photos.length > 0;
        if (manual || hasPendingWork) setSyncing(true);
        const checkingReview = entries.some((entry) => entry.status === 'conflict');
        let full = entries.some((entry) => entry.status === 'acknowledged');
        if (checkingReview) {
          const requestIds = entries
            .filter((entry) => entry.status === 'conflict' && entry.reviewRecorded)
            .slice(0, 100)
            .map((entry) => entry.id);
          const checkKey = JSON.stringify([
            current.current?.actor.branchId,
            current.current?.actor.id,
            current.current?.revision,
            requestIds,
          ]);
          if (requestIds.length && (manual || syncReviewChecked.current !== checkKey)) {
            await api('sync-check', { requestIds });
            syncReviewChecked.current = checkKey;
          }
          await refresh(full);
          full = false;
          entries = await queued();
        }
        const unresolved: OutboxEntry[] = [];
        let auditBlocked = false;
        for (const entry of entries.filter(awaitsSync)) {
          const finishesAudit =
            entry.command.type === 'finish_audit' ||
            (entry.command.type === 'v4' && entry.command.payload.action === 'submit_audit');
          if (auditBlocked && !finishesAudit) continue;
          const reviewDependency = syncReviewDependency(entry, unresolved);
          if (entry.status === 'conflict' || (!reviewDependency && syncBlocker(entry, unresolved))) {
            unresolved.push(entry);
            continue;
          }
          const dependency = reviewDependency ?? entry.dependsOnConflict;
          const command = dependency
            ? {
                ...entry.command,
                payload: { ...entry.command.payload, syncAfterConflict: dependency },
              }
            : entry.command;
          const response = await sendCommands([command]);
          const result = response?.results?.[0];
          if (result?.id !== entry.id || !['accepted', 'review', 'conflict'].includes(result.status))
            throw new ApiError('Respuesta incompleta del servidor.', 'INVALID_RESPONSE', 502);
          if (result.code === 'AUDIT_ACTIVE') {
            // Conserva la operación pendiente y permite que el conteo que la desbloquea avance.
            auditBlocked = true;
            continue;
          }
          recentResults.current.set(entry.id, result);
          const status: OutboxEntry['status'] =
            result.finalRejection || isFinalRejection(entry, result)
              ? 'rejected'
              : result.status === 'conflict'
                ? 'conflict'
                : 'acknowledged';
          const updated = {
            status,
            result,
            message: result.message,
            reviewRecorded: result.syncReview === true,
          };
          await db.outbox.update(entry.id, updated);
          full = true;
          if (result.status === 'conflict') toast(result.message);
          if (status === 'conflict') unresolved.push({ ...entry, ...updated });
        }
        for (const photo of photos) {
          try {
            const blob = photoBlob(photo);
            const target = await api('attachments/upload', { id: photo.id });
            if (target.completed) {
              await db.photos.delete(photo.id);
              full = true;
              continue;
            }
            if (testGateway) {
              await fetch(
                `${testGateway.replace('/dexter', '')}/test-upload/${photo.id}?path=${encodeURIComponent(target.path)}`,
                { method: 'PUT', body: blob },
              );
            } else {
              const uploaded = await supabase!.storage
                .from('evidence')
                .uploadToSignedUrl(target.path, target.token, blob, { contentType: blob.type });
              if (uploaded.error) throw uploaded.error;
            }
            await api('attachments/complete', { id: photo.id, path: target.path });
            await db.photos.delete(photo.id);
            full = true;
          } catch (e) {
            await db.photos.update(photo.id, { error: (e as Error).message });
          }
        }
        if (!checkingReview || full) await refresh(full);
        resetRetry();
      } catch (e) {
        if (await revokeCachedAccess(e)) return;
        handleSyncError(e);
      } finally {
        try {
          if (live.current) {
            setSyncing(false);
            if (hasPendingWork) await updatePending();
          }
        } finally {
          syncLock.current = false;
          finishSync();
        }
      }
    },
    [handleSyncError, refresh, resetRetry, revokeCachedAccess, toast, updatePending],
  );
  const syncNow = useCallback(() => sync(true), [sync]);
  const run = useCallback(
    (
      type: CommandType,
      payload: Record<string, unknown> = {},
      options: { onlineOnly?: boolean; at?: string } = {},
    ): Promise<Result> => {
      const work = async () => {
        if (installingUpdate.current)
          throw new Error('Espera a que termine la actualización de la aplicación.');
        if (switchingBranch.current) throw new Error('Espera a que termine el cambio de local.');
        if (preview.current) throw new Error(previewReadOnlyMessage);
        let committed = false;
        localWrites.current++;
        lastActivity.current = Date.now();
        try {
          const snapshot = current.current;
          if (!snapshot) throw new Error('Inicia sesión.');
          if (snapshot.actor.registerAuthorizedBy && (await session())?.user.id !== snapshot.actor.id)
            throw new Error('La sesión de caja cambió. Vuelve a ingresar para registrar la operación.');
          const orderAssistant = isOrderAssistant(snapshot.actor, snapshot.state);
          if (
            orderAssistant &&
            !isCustomerOrderCommand(type) &&
            !(type === 'v4' && payload.action === 'receive') &&
            !(type === 'register_attachment' && hasPermission(snapshot.actor, 'inventory'))
          )
            throw new Error('Desde apoyo solo puedes tomar y enviar tus pedidos a caja.');
          const permission = commandPermission(type);
          if (permission && !hasPermission(snapshot.actor, permission))
            throw new Error('No tienes permiso para esta operación.');
          if (snapshot.branch && snapshot.branch.status !== 'active')
            throw new Error('Este local no está activo. Consulta Locales y mensualidades.');
          const isOnline = online && navigator.onLine;
          const requiresOnline =
            options.onlineOnly ||
            (ONLINE_TYPES.has(type) &&
              !(
                type === 'v4' &&
                ['request_opening_void', 'purchase_download', 'open_candy_batch'].includes(
                  String(payload.action),
                )
              )) ||
            (type === 'v4' && payload.action === 'review_opening_void') ||
            ((type === 'open_bag' || type === 'open_package') && payload.correction === true) ||
            (type === 'count' && payload.preview !== undefined) ||
            (type === 'request_shift' &&
              (snapshot.actor.role === 'admin' || snapshot.actor.registerAuthorizedBy) &&
              isOnline) ||
            orderAssistant ||
            snapshot.actor.role === 'apoyo' ||
            type === 'redeem_coupon' ||
            (type === 'pay' && (isOnline || (Array.isArray(payload.codes) && payload.codes.length > 0)));
          if (requiresOnline && (!navigator.onLine || !online))
            throw new Error('Esta operación requiere conexión.');
          const shift =
            operatingShift(snapshot.state) ??
            snapshot.state.shifts.find((x) => x.status === 'requested' || x.status === 'provisional');
          const sequence = ((await getMeta<number>('sequence')) ?? 0) + 1;
          const treasuryExpense =
            (type === 'expense' && payload.source === 'treasury') ||
            (type === 'create_shipment' && payload.paidWith === 'treasury');
          if (
            (type === 'request_shift' ||
              (snapshot.actor.registerAuthorizedBy &&
                ['submit_blind_count', 'submit_closing'].includes(type))) &&
            (await db.outbox.toArray()).some(
              (entry) =>
                belongsToBranch(entry, snapshot) &&
                awaitsSync(entry) &&
                entry.command.type === type &&
                (type === 'request_shift' || entry.command.shiftId === shift?.id),
            )
          )
            throw new Error(
              type === 'request_shift'
                ? 'La solicitud de turno sigue pendiente. Usa Sincronizar ahora para consultar su estado.'
                : 'Este paso del relevo está pendiente. Sincroniza y espera su confirmación antes de repetirlo.',
            );
          const command: Command = {
            id: crypto.randomUUID(),
            branchId: snapshot.actor.branchId,
            type,
            actorId: snapshot.actor.id,
            deviceId: snapshot.actor.deviceId,
            shiftId: treasuryExpense ? undefined : shift?.id,
            at: options.at ?? new Date().toISOString(),
            configVersion: snapshot.state.settings[0].version,
            sequence,
            payload: { ...payload, ...(!isOnline ? { offline: true } : {}) },
          };
          const orderId = syncOrderId(command);
          const payment = type === 'pay' || type === 'redeem_coupon';
          const sourceOrder = snapshot.state.orders.find((order) => order.id === orderId);
          if (sourceOrder && ['pay', 'deliver'].includes(type))
            command.payload.syncIntent = orderSyncIntent(sourceOrder, command);
          if (orderId) {
            const queued = (await db.outbox.toArray()).filter(
              (entry) =>
                belongsToBranch(entry, snapshot) &&
                awaitsSync(entry) &&
                syncOrderId(entry.command) === orderId,
            );
            if (
              !isOnline &&
              type !== 'create_order' &&
              !queued.some((entry) => entry.command.type === 'create_order' && entry.status === 'pending')
            )
              throw new Error(
                'Sin conexión solo puedes editar y cobrar pedidos nuevos creados en este equipo. El pedido compartido queda en consulta.',
              );
            if (
              isOnline &&
              type !== 'create_order' &&
              !queued.some((entry) => entry.command.type === 'create_order' && entry.status === 'pending')
            ) {
              const lease = await api<{ allowed: boolean; owner?: string }>('order-lease', {
                orderId,
                action: 'acquire',
              });
              if (!lease.allowed)
                throw new Error(
                  'Este pedido lo está editando ' +
                    (lease.owner ?? 'otro equipo') +
                    '. Espera a que termine.',
                );
            }
            const conflict = queued.find((entry) => entry.status === 'conflict');
            if (!payment && queued.some((entry) => ['pay', 'redeem_coupon'].includes(entry.command.type)))
              throw new Error(
                'El cobro de este pedido está pendiente de confirmación. Sincroniza antes de editarlo o registrar otra entrega.',
              );
            if (conflict)
              throw new Error(
                `Este pedido tiene la operación ${conflict.sequence} por conciliar. Revisa Estado de sincronización.`,
              );
            if (
              queued.some(
                (entry) =>
                  (type === 'send_order' && entry.command.type === type) ||
                  (payment && ['pay', 'redeem_coupon'].includes(entry.command.type)),
              )
            )
              throw new Error(
                'Esta acción ya está pendiente de sincronización. Revisa Estado de sincronización.',
              );
            if (payment) {
              const order = current.current?.state.orders.find((item) => item.id === orderId);
              if (order?.status === 'paid') throw new Error('El cobro de este pedido ya está registrado.');
              if (order && payload.expectedVersion !== undefined && order.version !== payload.expectedVersion)
                throw new Error('El pedido cambió. Revisa los productos y el total antes de cobrar.');
            }
          }
          const optimistic = !requiresOnline;
          let next = snapshot.state,
            result: Result = { id: command.id, status: 'accepted', message: 'Pendiente de validación.' };
          if (optimistic) {
            const applied = applyCommand(
              snapshot.state,
              command,
              { ...snapshot.actor, online: isOnline },
              new Date().toISOString(),
              undefined,
              { employeePreview: true },
            );
            next =
              snapshot.actor.role === 'admin' ? applied.state : employeeView(applied.state, snapshot.actor);
            result = applied.result;
          }
          if (type === 'update_order') {
            const intendedOrder = next.orders.find((order) => order.id === orderId);
            if (intendedOrder) command.payload.syncIntent = orderSyncIntent(intendedOrder, command);
          }
          await db.transaction('rw', db.meta, db.outbox, async () => {
            await db.outbox.add({
              id: command.id,
              branchId: snapshot.actor.branchId,
              actorId: snapshot.actor.id,
              sequence,
              command,
              ...(snapshot.actor.registerAuthorizedBy ? { registerDeviceId: snapshot.actor.deviceId } : {}),
              optimistic,
              status: 'pending',
            });
            await db.meta.put({ key: 'sequence', value: sequence });
            if (optimistic) {
              const cache = offlineSnapshot({ ...snapshot, state: next });
              await db.meta.put({ key: 'snapshot', value: cache });
              if (snapshot.actor.branchId)
                await db.meta.put({
                  key: `snapshot:${snapshot.actor.branchId}:${snapshot.actor.id}`,
                  value: cache,
                });
            }
          });
          // En el mismo paso en que la operación entra a la copia local, sin esperas.
          outboxWrites.current++;
          committed = true;
          localWrites.current--;
          if (optimistic) {
            current.current = { ...snapshot, state: next };
            setData(current.current);
            await updatePending();
            void sync();
            return { ...result, pendingSync: true };
          }
          await updatePending();
          await sync();
          if ((await db.outbox.get(command.id))?.status === 'pending' && navigator.onLine) await sync();
          const saved = await db.outbox.get(command.id);
          if (saved?.status === 'conflict' || saved?.status === 'rejected') throw new Error(saved.message);
          if (saved?.status === 'pending')
            throw new Error(
              'Validación pendiente. No repitas la operación; se reintentará con el mismo identificador.',
            );
          const confirmed = saved?.result ??
            recentResults.current.get(command.id) ?? {
              ...result,
              referenceId: current.current?.state.audit.find((x) => x.eventId === command.id)?.referenceId,
            };
          if (confirmed.approvalPending) toast(confirmed.message);
          return confirmed;
        } finally {
          if (!committed) localWrites.current--;
        }
      };
      const promise = commandLock.current.then(work, work);
      commandLock.current = promise.catch(() => {});
      return promise;
    },
    [online, sync, toast, updatePending],
  );
  const photo = useCallback(
    async (file: File, { requireUpload = false }: { requireUpload?: boolean } = {}) => {
      if (installingUpdate.current)
        throw new Error('Espera a que termine la actualización de la aplicación.');
      if (switchingBranch.current) throw new Error('Espera a que termine el cambio de local.');
      const branchId = current.current?.actor.branchId;
      if (preview.current) throw new Error(previewReadOnlyMessage);
      const blob = await compressPhoto(file),
        key = crypto.randomUUID();
      if (preview.current) throw new Error(previewReadOnlyMessage);
      if (branchId !== current.current?.actor.branchId || switchingBranch.current || installingUpdate.current)
        throw new Error('El local cambió. Selecciona la fotografía de nuevo.');
      const actor = current.current!.actor;
      await db.photos.add({
        id: key,
        branchId,
        actorId: actor.id,
        ...(actor.registerAuthorizedBy ? { registerDeviceId: actor.deviceId } : {}),
        bytes: await blob.arrayBuffer(),
        mime: blob.type,
        status: 'pending',
      });
      await run('register_attachment', { id: key, name: file.name, mime: blob.type, size: blob.size });
      if (requireUpload) {
        for (let attempt = 0; attempt < 2 && (await db.photos.get(key)); attempt++) await sync(true);
        if (await db.photos.get(key))
          throw new Error(
            'El comprobante sigue pendiente de subir. Revisa la conexión y vuelve a intentarlo.',
          );
      }
      return key;
    },
    [run, sync],
  );
  const unlockOffline = useCallback(
    async (pin: string) => {
      const user = (await session())?.user;
      const selection = user ? await getActiveBranch(user.id) : undefined;
      const suffix = selection?.userId === user?.id ? `${selection?.id}:${user?.id}` : '';
      const saved = await getMeta<{ salt: string; hash: string; userId: string; branchId?: string }>(
        suffix ? `local-pin:${suffix}` : 'local-pin',
      );
      const cached = await getMeta<Snapshot>(suffix ? `snapshot:${suffix}` : 'snapshot');
      if (
        !saved ||
        !cached?.actor.primary ||
        (cached.actor.registerAuthorizedBy &&
          (cached.actor.id !== user?.id || cached.actor.requiresPinChange)) ||
        saved.userId !== cached.actor.id ||
        (saved.branchId !== undefined && saved.branchId !== cached.actor.branchId) ||
        !constantEqual(await pinHash(pin, saved.salt), saved.hash)
      )
        return false;
      const offline = { ...cached, actor: { ...cached.actor, superAdmin: undefined } };
      preview.current = null;
      setPreviewRole(null);
      setViewRole(null);
      current.current = offline;
      setData(offline);
      setOnline(false);
      setLastSync((await getMeta<string>('lastSync')) ?? null);
      await updatePending();
      return true;
    },
    [updatePending],
  );
  const authorizeOffline = useCallback(
    async (shiftId: string, pin: string, permitId: string) => {
      if (preview.current) throw new Error(previewReadOnlyMessage);
      const permits = (await getMeta<OfflineAuthorizer[]>('offline-permits')) ?? [],
        permit = permits.find(
          (x) =>
            x.id === permitId &&
            (x.branchId
              ? x.branchId === current.current?.actor.branchId
              : current.current?.branch?.legacy || !current.current?.actor.branchId) &&
            x.expiresAt > new Date().toISOString(),
        );
      if (!permit) throw new Error('No hay una autorización vigente para este equipo.');
      let token: string;
      try {
        token = await decryptPermit(pin, permit);
      } catch {
        throw new Error('PIN de contingencia incorrecto.');
      }
      const saved = current.current!;
      current.current = { ...saved, actor: { ...saved.actor, offlineAdminId: permit.adminId } };
      try {
        return await run('authorize_shift', { shiftId, offlinePermit: token, base: 0 });
      } finally {
        if (current.current)
          current.current = {
            ...current.current,
            actor: { ...current.current.actor, offlineAdminId: undefined },
          };
      }
    },
    [run],
  );
  const changeView = useCallback(
    (role: Role | null) => {
      if (!current.current?.actor.superAdmin) return false;
      if (role !== null && !['admin', 'encargado', 'apoyo'].includes(role)) return false;
      if (role !== null && (localWrites.current > 0 || syncLock.current || pending.length || photosPending)) {
        toast('Termina y sincroniza las operaciones pendientes antes de cambiar de vista.');
        return false;
      }
      preview.current = isReadOnlyView(role) ? role : null;
      setPreviewRole(preview.current);
      setViewRole(role);
      return true;
    },
    [pending, photosPending, toast],
  );
  const visibleData = useMemo(
    () => (data?.actor.superAdmin && viewRole ? rolePreview(data, viewRole) : data),
    [data, viewRole],
  );
  const installUpdate = useCallback(async (activate: () => Promise<void>) => {
    if (installingUpdate.current || switchingBranch.current || localWrites.current > 0)
      throw new Error('Espera a que termine la operación en curso antes de actualizar.');
    installingUpdate.current = true;
    try {
      await commandLock.current;
      // The outbox and photos are durable. Startup resumes synchronization with the same IDs.
      await activate();
    } finally {
      installingUpdate.current = false;
    }
  }, []);
  const switchBranch = useCallback(
    async (branchId: string) => {
      if (!current.current || current.current.actor.branchId === branchId) return;
      if (!online || !navigator.onLine) throw new Error('Cambiar de local requiere conexión.');
      if (preview.current) throw new Error('Vuelve a Superadministrador para cambiar de local.');
      if (switchingBranch.current || localWrites.current > 0 || installingUpdate.current)
        throw new Error('Espera a que termine la sincronización.');
      switchingBranch.current = true;
      try {
        if (syncLock.current) await syncDone.current;
        const saved = current.current;
        if (!saved || saved.actor.branchId === branchId) return;
        const queued = (await db.outbox.toArray()).some((x) => x.actorId === saved.actor.id && awaitsSync(x));
        const photos = (await db.photos.toArray()).some(
          (x) => x.actorId === saved.actor.id && x.status === 'pending',
        );
        if (queued || photos)
          throw new Error('Sincroniza y resuelve los registros pendientes antes de cambiar de local.');
        const access = saved.access?.branches.some((b) => b.id === branchId)
          ? saved.access
          : await api<NonNullable<Snapshot['access']>>('access');
        if (!access.branches.some((b) => b.id === branchId))
          throw new Error('No tienes acceso a este local.');
        try {
          await setActiveBranch(branchId, saved.actor.id);
          setPreviewRole(null);
          preview.current = null;
          setViewRole(null);
          try {
            await load();
          } catch (e) {
            if (!(e instanceof ApiError && e.code === 'DEVICE_REQUIRED' && saved.actor.role === 'admin'))
              throw e;
            const device = await api('devices/self', { name: 'Navegador de administración', primary: false });
            await saveDeviceCredential({ id: device.deviceId, token: device.deviceToken });
            await load();
          }
          if (current.current?.actor.branchId !== branchId) throw new Error('No tienes acceso a este local.');
          toast('Local seleccionado.');
        } catch (e) {
          if (saved.actor.branchId) await setActiveBranch(saved.actor.branchId, saved.actor.id);
          await remember(saved);
          throw e;
        }
      } finally {
        switchingBranch.current = false;
      }
    },
    [load, online, remember, toast],
  );
  // Borra al abrir la copia vencida o de una sesión que ya terminó, aunque nadie vuelva a ingresar.
  useEffect(() => {
    void session()
      .then((active) => readAdminBase(active?.user.id))
      .catch(() => {});
  }, []);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (localWrites.current > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);
  const outageBusy = useRef(false);
  useEffect(() => {
    if (!data?.actor.primary || outageBusy.current || switchingBranch.current) return;
    outageBusy.current = true;
    void (async () => {
      const outageKey = `active-outage:${data.actor.branchId ?? 'legacy'}`;
      const active = await getMeta<string>(outageKey);
      if (!online && !active) {
        const result = await run('outage');
        await setMeta(outageKey, result.referenceId);
      } else if (online && active) {
        await run('outage', { id: active, until: new Date().toISOString() });
        await setMeta(outageKey, null);
      }
    })()
      .catch(() => {})
      .finally(() => {
        outageBusy.current = false;
      });
  }, [online, data?.actor.id, data?.actor.branchId, run]);
  useEffect(() => {
    live.current = true;
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      lastInteraction.current = Date.now();
      void sync();
    };
    const reconnected = () => {
      retry.current.after = 0;
      refreshWhenVisible();
    };
    const interacted = () => {
      lastInteraction.current = Date.now();
      if (document.visibilityState === 'visible' && syncOnInteraction(sinceSync.current)) void sync();
    };
    // Cada 5 s se decide si ya toca consultar: cada 5 s con actividad reciente, cada 15 s en uso
    // normal y cada 30 o 60 s tras diez minutos sin tocar la pantalla.
    const tick = () => {
      sinceSync.current += SYNC_FAST_MS;
      if (document.visibilityState !== 'visible') return;
      const due = syncInterval({
        now: Date.now(),
        lastActivity: lastActivity.current,
        lastInteraction: lastInteraction.current,
        pendingWork: pendingWork.current || retry.current.failures > 0,
        snapshot: current.current,
      });
      if (sinceSync.current >= due) void sync();
    };
    window.addEventListener('online', reconnected);
    window.addEventListener('offline', markOffline);
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('pointerdown', interacted, { capture: true, passive: true });
    window.addEventListener('keydown', interacted, { capture: true, passive: true });
    const timer = setInterval(tick, SYNC_FAST_MS);
    return () => {
      live.current = false;
      clearInterval(timer);
      window.removeEventListener('online', reconnected);
      window.removeEventListener('offline', markOffline);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('pointerdown', interacted, { capture: true });
      window.removeEventListener('keydown', interacted, { capture: true });
    };
  }, [sync, markOffline]);
  return (
    <Context.Provider
      value={{
        data: visibleData,
        sessionActor: data?.actor ?? null,
        viewRole,
        previewing: !!(data?.actor.superAdmin && isReadOnlyView(viewRole)),
        changeView,
        switchBranch,
        online,
        reconnecting,
        pending,
        rejected,
        photosPending,
        syncing,
        lastSync,
        error,
        load,
        run,
        sync: syncNow,
        installUpdate,
        photo,
        unlockOffline,
        authorizeOffline,
        leave,
        reset,
        toast,
      }}
    >
      {children}
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
    </Context.Provider>
  );
}
export async function cacheLocalPin(pin: string, userId: string) {
  const salt = randomToken(16);
  const branch = await getActiveBranch(userId);
  const saved = {
    userId,
    branchId: branch?.userId === userId ? branch.id : undefined,
    salt,
    hash: await pinHash(pin, salt),
  };
  await setMeta('local-pin', saved);
  if (saved.branchId) await setMeta(`local-pin:${saved.branchId}:${userId}`, saved);
}
