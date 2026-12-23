import type { Session, SupabaseClient } from '@supabase/supabase-js';
import type { Attachment, Collection, Command, Device, Profile, Result, State } from '../domain/types.ts';
import type { CounterScope, CounterSnapshot, StateChanges } from './counter-state.ts';
import { counterState } from './counter-state.ts';
import {
  applyRawDelta,
  changedIds,
  RAW_CACHE_TTL_MS,
  createRawCacheStore,
  type RawCacheStore,
  type RawDelta,
  type RawSnapshot,
} from './raw-cache.ts';
import { staffDeltaApplies } from './staff-history.ts';
export interface DeviceSecret extends Device {
  tokenHash: string;
}
type DeviceFilter = { id: string } | { userId: string };
export interface AuthIdentity {
  id: string;
  aal: 'aal1' | 'aal2';
  sessionId?: string;
}
type SyncRead = RawSnapshot & {
  changedIds: Record<string, string[]>;
  deleted?: RawDelta['deleted'];
};
/** Identificador tal como lo guarda Postgres: un valor distinto no puede coincidir con ninguna fila. */
const STORED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isStoredId = (value: unknown): value is string =>
  typeof value === 'string' && STORED_UUID.test(value);
export interface Backend {
  readonly branchId?: string;
  forBranch(branchId: string): Backend;
  platform(actorId: string, action: string, payload?: Record<string, unknown>): Promise<any>;
  verifyUser(token: string): Promise<AuthIdentity | null>;
  /** Una persona; en un local, solo su fila de ese local (rol, estado y permisos del local). */
  profile(id: string): Promise<Profile | null>;
  profiles(): Promise<Profile[]>;
  saveProfile(profile: Profile): Promise<void>;
  /** Un equipo por id, del local si el backend está acotado a uno. */
  device(id: unknown): Promise<DeviceSecret | null>;
  devices(filter?: DeviceFilter): Promise<DeviceSecret[]>;
  saveDevice(device: DeviceSecret): Promise<void>;
  setPrimary(id: string): Promise<void>;
  loadSync?(since: number, staff?: boolean, observedRevision?: number): Promise<SyncRead>;
  /** Solo para la respuesta incremental de un administrador. No es una copia completa del local. */
  loadAdminDelta?(since: number, observedRevision: number): Promise<SyncRead | undefined>;
  loadQuote?(orderId: string, codes: string[]): Promise<RawSnapshot>;
  loadShiftPreview?(shiftId: unknown, closing: boolean): Promise<State>;
  loadStaffSnapshot?(): Promise<RawSnapshot>;
  /** Inicio administrativo v6. Su historial parcial solo sirve para la respuesta de lectura. */
  loadAdminSnapshot?(ids: string[], versions: number[]): Promise<RawSnapshot>;
  loadHistory?(
    before?: number,
    limit?: number,
  ): Promise<{
    audit: State['audit'];
    parameters: State['parameters'];
    nextBefore?: number;
  }>;
  /** Estado completo del local. Con enrich: false, sin completar fotos ni avisos, que no siempre se usan. */
  load(options?: { enrich?: boolean }): Promise<{ state: State; revision: number }>;
  /** Una foto del local como sale en load(), y si algún sabor del local la usa como imagen. */
  attachment(id: unknown): Promise<{ attachment?: Attachment; flavorImage: boolean }>;
  loadCounter(scope: CounterScope): Promise<CounterSnapshot>;
  revision(): Promise<number>;
  receipt(id: string): Promise<{ actorId: string; result: Result } | null>;
  commit(
    revision: number,
    command: Command,
    state: StateChanges,
    result: Result,
    registerSession?: string,
  ): Promise<Result>;
  security(action: string, payload?: Record<string, unknown>): Promise<any>;
  superAdmin(action: string, payload?: Record<string, unknown>): Promise<any>;
  rate(key: string, limit?: number, seconds?: number): Promise<boolean>;
  createAuthUser(email: string, password: string): Promise<string>;
  deleteAuthUser(id: string): Promise<void>;
  pinSession(id: string): Promise<Session>;
  signedUpload(path: string): Promise<{ path: string; token: string; signedUrl: string }>;
  download(path: string): Promise<Blob>;
  signedDownload(path: string): Promise<string>;
  finalizePhoto(from: string, to: string): Promise<void>;
  deletePhoto(path: string): Promise<void>;
  securityAudit(actorId: string, deviceId: string, action: string, detail: string): Promise<void>;
}
function checked<T>(result: { data: T; error: any }): NonNullable<T> {
  if (result.error) throw result.error;
  return result.data as NonNullable<T>;
}
type HistoryScope = { ids: string[]; versions: number[] };
type PackedOrder = Omit<State['orders'][number], 'componentCosts'> & { componentCosts?: number };
type PackedSnapshot = {
  revision: number;
  state: Omit<State, 'orders'> & { orders: PackedOrder[] };
  costs: NonNullable<State['orders'][number]['componentCosts']>[];
};

function unpackSnapshot({ revision, state, costs }: PackedSnapshot): RawSnapshot {
  const orders = state.orders.map(({ componentCosts: index, ...order }) => {
    if (index === undefined) return order;
    if (!Number.isSafeInteger(index) || index < 0 || index >= costs.length)
      throw new Error('Índice de costos inválido en el estado de pedidos.');
    return { ...order, componentCosts: costs[index] };
  });
  return { revision, state: { ...state, orders } };
}
export class SupabaseBackend implements Backend {
  constructor(
    public client: SupabaseClient,
    private authClient: () => SupabaseClient,
    public readonly branchId?: string,
    private readonly rawCache: RawCacheStore = createRawCacheStore(),
  ) {}
  forBranch(branchId: string): Backend {
    return new SupabaseBackend(this.client, this.authClient, branchId, this.rawCache);
  }
  async platform(actorId: string, action: string, payload: Record<string, unknown> = {}) {
    return checked(
      await this.client.rpc('dexter_platform', { p_actor: actorId, p_action: action, p_payload: payload }),
    );
  }
  async verifyUser(token: string) {
    const { data, error } = await this.client.auth.getUser(token);
    if (error || !data.user) return null;
    try {
      const claims = JSON.parse(atob(token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')));
      return {
        id: data.user.id,
        aal: claims.aal === 'aal2' ? 'aal2' : 'aal1',
        sessionId: typeof claims.session_id === 'string' ? claims.session_id : undefined,
      } as const;
    } catch {
      return null;
    }
  }
  async profile(id: string) {
    if (this.branchId) {
      if (!isStoredId(id)) return null;
      const result = await this.client.rpc('dexter_branch_profile', { p_branch: this.branchId, p_user: id });
      // Mientras la migración no esté aplicada se conserva la lectura de todo el equipo.
      if (result.error?.code === 'PGRST202')
        return (await this.profiles()).find((p: Profile) => p.id === id) ?? null;
      return (checked(result) as Profile | null) ?? null;
    }
    const data = checked(await this.client.from('profiles').select('*').eq('id', id).maybeSingle());
    return data ? this.toProfile(data) : null;
  }
  private toProfile(p: any): Profile {
    return {
      id: p.id,
      name: p.name,
      username: p.username,
      role: p.role,
      active: p.active,
      permissions: p.permissions ?? {},
    };
  }
  async profiles() {
    if (this.branchId)
      return checked(
        await this.client.rpc('dexter_branch_profiles', { p_branch: this.branchId }),
      ) as Profile[];
    return checked(await this.client.from('profiles').select('*').order('created_at')).map((p: any) =>
      this.toProfile(p),
    );
  }
  async saveProfile(p: Profile) {
    if (this.branchId) {
      checked(await this.client.rpc('dexter_branch_profile_save', { p_branch: this.branchId, p_profile: p }));
      return;
    }
    checked(
      await this.client.from('profiles').upsert({
        id: p.id,
        name: p.name,
        username: p.username ?? null,
        role: p.role,
        active: p.active,
        permissions: p.permissions ?? {},
      }),
    );
  }
  private toDevice(d: any): DeviceSecret {
    return {
      id: d.id,
      userId: d.user_id ?? undefined,
      registerAuthorizedBy: d.register_authorized_by ?? undefined,
      name: d.name,
      active: d.active,
      primary: d.is_primary,
      tokenHash: d.token_hash,
      lastSeen: d.last_seen,
      branchId: d.branch_id,
    };
  }
  async device(id: unknown) {
    if (!isStoredId(id)) return null;
    let query = this.client.from('devices').select('*').eq('id', id);
    if (this.branchId) query = query.eq('branch_id', this.branchId);
    const row = checked(await query.maybeSingle());
    return row ? this.toDevice(row) : null;
  }
  async devices(filter?: DeviceFilter) {
    let query = this.client.from('devices').select('*');
    if (this.branchId) query = query.eq('branch_id', this.branchId);
    if (filter) query = 'id' in filter ? query.eq('id', filter.id) : query.eq('user_id', filter.userId);
    return checked(await query).map((d: any) => this.toDevice(d));
  }
  async saveDevice(d: DeviceSecret) {
    checked(
      await this.client.from('devices').upsert({
        id: d.id,
        user_id: d.userId,
        name: d.name,
        active: d.active,
        is_primary: d.primary,
        token_hash: d.tokenHash,
        last_seen: new Date().toISOString(),
        ...(this.branchId ? { branch_id: this.branchId } : {}),
      }),
    );
  }
  async setPrimary(id: string) {
    await this.security('device_primary', { id });
  }
  private cacheKey() {
    return this.branchId ?? 'legacy';
  }
  private async readRawState(history: HistoryScope | null = null): Promise<RawSnapshot> {
    if (this.branchId) {
      const result = await this.client.rpc('dexter_branch_read_state_packed', {
        p_branch: this.branchId,
        p_history: history,
      });
      // Solo una base anterior a la migración permite volver a la lectura original.
      if (result.error?.code !== 'PGRST202') return unpackSnapshot(checked(result) as PackedSnapshot);
    }
    return checked(
      await this.client.rpc(
        this.branchId ? 'dexter_branch_read_state' : 'dexter_read_state',
        this.branchId ? { p_branch: this.branchId } : {},
      ),
    ) as RawSnapshot;
  }
  private async readRawDelta(since: number): Promise<RawDelta> {
    return checked(
      await this.client.rpc(
        this.branchId ? 'dexter_branch_read_delta' : 'dexter_read_delta',
        this.branchId ? { p_branch: this.branchId, p_since: since } : { p_since: since },
      ),
    ) as RawDelta;
  }
  private hasWarmFullSnapshot() {
    const entry = this.rawCache.peek(this.cacheKey());
    return !!entry?.snapshot && Date.now() - entry.loadedAt <= RAW_CACHE_TTL_MS;
  }
  private async readStaffView(bootstrap: boolean): Promise<RawSnapshot> {
    const args = { p_branch: this.branchId, p_bootstrap: bootstrap };
    // La vista compacta no crece con el historial; mientras la migración no exista se usa la anterior.
    let result = await this.client.rpc('dexter_branch_read_staff_compact', args);
    if (result.error?.code === 'PGRST202')
      result = await this.client.rpc('dexter_branch_read_staff_view', args);
    if (result.error?.code === 'PGRST202') return this.readRawState();
    const raw = checked(result) as RawSnapshot;
    return { revision: raw.revision, state: counterState(raw.state) };
  }
  private async rawSnapshot(
    staff = false,
    observedRevision?: number,
    readDelta = (since: number) => this.readRawDelta(since),
  ): Promise<RawSnapshot> {
    const scoped = staff && !!this.branchId && !this.hasWarmFullSnapshot();
    const key = scoped ? 'staff:' + this.cacheKey() : this.cacheKey();
    const reload = () => (scoped ? this.readStaffView(false) : this.readRawState());
    const targetRevision = observedRevision ?? (await this.revision());
    const entry = this.rawCache.peek(key);
    const usable =
      !!entry?.snapshot &&
      Date.now() - entry.loadedAt <= RAW_CACHE_TTL_MS &&
      entry.snapshot.revision <= targetRevision;
    return this.rawCache.resolve(key, async (previous) => {
      if (usable && previous) {
        if (previous.revision === targetRevision) return previous;
        const delta = await readDelta(previous.revision);
        if (delta.revision < previous.revision || !staffDeltaApplies(previous, delta)) return reload();
        return applyRawDelta(previous, delta);
      }
      return reload();
    });
  }
  private async enrich(raw: RawSnapshot) {
    const state = JSON.parse(JSON.stringify(raw.state)) as State;
    const [uploads, dispatch] = await Promise.all([
      state.attachments.length ? this.security('media_list') : [],
      state.notifications.length ? this.security('notification_status') : [],
    ]);
    state.attachments = state.attachments.map((a: any) => ({
      ...a,
      ...uploads.find((u: any) => u.id === a.id),
    }));
    state.notifications = state.notifications.map((n: any) => ({
      ...n,
      ...dispatch.find((d: any) => d.id === n.id),
    }));
    return { state, revision: raw.revision };
  }
  async load({ enrich = true }: { enrich?: boolean } = {}) {
    const raw = await this.rawSnapshot();
    if (enrich) return this.enrich(raw);
    // Copia, como enrich: la caché del proceso no debe cambiar por quien lee.
    return { state: JSON.parse(JSON.stringify(raw.state)) as State, revision: raw.revision };
  }
  async attachment(id: unknown) {
    if (!isStoredId(id)) return { flavorImage: false };
    if (this.branchId) {
      const result = await this.client.rpc('dexter_branch_attachment', { p_branch: this.branchId, p_id: id });
      // Mientras la migración no esté aplicada se conserva la lectura del estado completo.
      if (result.error?.code !== 'PGRST202')
        return (
          (checked(result) as { attachment: Attachment; flavorImage: boolean } | null) ?? {
            flavorImage: false,
          }
        );
    }
    const { state } = await this.load();
    return {
      attachment: state.attachments.find((a) => a.id === id),
      flavorImage: state.flavors.some((f) => f.imageId === id),
    };
  }
  async loadAdminSnapshot(ids: string[], versions: number[]) {
    if (!this.branchId || this.hasWarmFullSnapshot()) return this.load();
    const read = () => this.readRawState({ ids, versions });
    // Las colas son propias de cada equipo. Solo compartimos arranques sin pendientes
    // del mismo local y revisión, nunca bajo la clave completa ni la del personal.
    if (ids.length || versions.length) return this.enrich(await read());
    const key = 'admin-start:' + this.cacheKey();
    const observed = await this.revision();
    const entry = this.rawCache.peek(key);
    const fresh = entry && Date.now() - entry.loadedAt <= RAW_CACHE_TTL_MS;
    const raw = await this.rawCache.resolve(key, async (previous) =>
      fresh && previous?.revision === observed ? previous : read(),
    );
    // Una lectura simultánea puede haber empezado antes de la revisión observada.
    return this.enrich(raw.revision < observed ? await read() : raw);
  }
  async loadStaffSnapshot() {
    if (!this.branchId || this.hasWarmFullSnapshot()) return this.load();
    const raw = await this.readStaffView(true);
    // This bootstrap contains every input used by subsequent staff deltas.
    // Always read new bootstrap clocks, but don't displace an in-flight refresh.
    const key = 'staff:' + this.cacheKey();
    if (!this.rawCache.peek(key)) await this.rawCache.resolve(key, async () => raw);
    return this.enrich(raw);
  }
  async loadAdminDelta(since: number, observedRevision: number): Promise<SyncRead | undefined> {
    if (!this.branchId || since >= observedRevision) return;
    const delta = await this.readRawDelta(since);
    if (delta.revision < observedRevision || !delta.changes) return;
    // redactState oculta la remesa al destinatario de un traslado en tránsito. Un cierre puede
    // referirse a un traslado sin cambios, por lo que se necesita la lectura habitual en ese caso.
    const state = counterState(delta.changes as StateChanges);
    if (state.shifts.some((shift) => shift.closingFlow?.versions.some((version) => version.transferId)))
      return this.loadSync(since, false, observedRevision, delta);
    const ids = changedIds(delta);
    const raw = { revision: delta.revision, state };
    // Nunca insertar esta respuesta parcial en la caché que utilizan los comandos o los empleados.
    return { ...(await this.enrichChanged(raw, ids)), changedIds: ids, deleted: delta.deleted ?? [] };
  }
  async loadSync(since: number, staff = false, observedRevision?: number, receivedDelta?: RawDelta) {
    const readDelta = async (from: number) => {
      if (receivedDelta && from === since) return receivedDelta;
      const result = await this.readRawDelta(from);
      // Only reuse a cache refresh when it covers the client's entire revision range.
      if (from === since) receivedDelta = result;
      return result;
    };
    let raw = await this.rawSnapshot(staff, observedRevision, readDelta);
    let delta: RawDelta = { revision: raw.revision };
    const attempts = 2;
    for (let attempt = 0; attempt < attempts && raw.revision > since; attempt++) {
      delta = receivedDelta ?? (await this.readRawDelta(since));
      if (delta.revision < raw.revision) {
        receivedDelta = undefined;
        raw = await this.rawSnapshot(staff);
        continue;
      }
      if (delta.revision > raw.revision) {
        // Este delta repite filas que una vista compacta ya entregó sumadas: se avanza solo con lo nuevo.
        if (raw.state.staffHistory) {
          receivedDelta = undefined;
          raw = await this.rawSnapshot(staff);
          // Si era el último intento, el delta ya no cubre la revisión nueva de la vista: viajan
          // todas sus filas y el gateway aplica la visibilidad del empleado.
          if (attempt === attempts - 1) delta = { revision: raw.revision, changes: raw.state };
          continue;
        }
        raw = applyRawDelta(raw, delta);
      }
      break;
    }
    const ids = changedIds(delta);
    // Un delta solo envía las filas que cambiaron: basta con completar esas fotos y avisos.
    // Si el cliente viene de una revisión posterior recibe el estado completo, completo como antes.
    const state = since > raw.revision ? await this.enrich(raw) : await this.enrichChanged(raw, ids);
    return { ...state, changedIds: ids, deleted: delta.deleted ?? [] };
  }
  private async enrichChanged(raw: RawSnapshot, ids: Record<Collection, string[]>) {
    const state = JSON.parse(JSON.stringify(raw.state)) as State;
    const photos = new Set(ids.attachments);
    if (state.attachments.some((a) => photos.has(a.id))) {
      const uploads = await this.mediaFor([...photos]);
      state.attachments = state.attachments.map((a: any) =>
        photos.has(a.id) ? { ...a, ...uploads.find((u: any) => u.id === a.id) } : a,
      );
    }
    const notices = new Set(ids.notifications);
    if (state.notifications.some((n) => notices.has(n.id))) {
      const dispatch = await this.security('notification_status');
      state.notifications = state.notifications.map((n: any) =>
        notices.has(n.id) ? { ...n, ...dispatch.find((d: any) => d.id === n.id) } : n,
      );
    }
    return { state, revision: raw.revision };
  }
  /** Estado de subida de algunas fotos del local, con la misma forma que media_list. */
  private async mediaFor(ids: string[]) {
    if (!this.branchId) return this.security('media_list');
    const result = await this.client.rpc('dexter_branch_media', { p_branch: this.branchId, p_ids: ids });
    if (result.error?.code === 'PGRST202') return this.security('media_list');
    return checked(result);
  }
  async loadHistory(before?: number, limit = 100) {
    const rpc = this.branchId ? 'dexter_branch_read_history' : 'dexter_read_history';
    const raw = checked(
      await this.client.rpc(
        rpc,
        this.branchId
          ? { p_branch: this.branchId, p_before: before ?? null, p_limit: limit }
          : { p_before: before ?? null, p_limit: limit },
      ),
    ) as { audit?: State['audit']; parameters?: State['parameters']; nextBefore?: number | null };
    return {
      audit: raw.audit ?? [],
      parameters: raw.parameters ?? [],
      ...(raw.nextBefore === null || raw.nextBefore === undefined ? {} : { nextBefore: raw.nextBefore }),
    };
  }
  async revision() {
    return (await this.security('revision')).revision as number;
  }
  async loadShiftPreview(shiftId: unknown, closing: boolean) {
    if (!isStoredId(shiftId)) return counterState({});
    if (this.branchId && !this.hasWarmFullSnapshot()) {
      const result = await this.client.rpc('dexter_branch_shift_preview', {
        p_branch: this.branchId,
        p_shift: shiftId,
        p_closing: closing,
      });
      if (result.error?.code !== 'PGRST202') return counterState(checked(result) as StateChanges);
    }
    return (await this.load({ enrich: false })).state;
  }
  async loadQuote(orderId: string, codes: string[]) {
    if (!this.branchId || this.hasWarmFullSnapshot()) return this.load({ enrich: false });
    const result = await this.client.rpc('dexter_branch_read_counter', {
      p_branch: this.branchId,
      p_scope: { orderId, codes: codes.map((code) => code.trim().toUpperCase()), checkout: false },
    });
    if (result.error?.code === 'PGRST202') return this.load({ enrich: false });
    const raw = checked(result) as CounterSnapshot;
    const state = counterState(raw.state);
    // Una corrección puede necesitar el ticket anulado, su aprobación y los cupones originales.
    if (
      state.orders.some(
        (order) => order.carriedCouponFromId || order.replacesId || order.paymentCredit != null,
      )
    )
      return this.load({ enrich: false });
    return { state, revision: raw.revision };
  }
  async loadCounter(scope: CounterScope) {
    const cached = scope.checkout && this.rawCache.peek(this.cacheKey());
    if (
      cached &&
      cached.snapshot?.state.settings[0]?.v4Enabled &&
      Date.now() - cached.loadedAt <= RAW_CACHE_TTL_MS
    ) {
      // load() rechecks the database revision before using this worker's copy.
      return { ...(await this.load()), checkoutContext: true };
    }
    const args = { p_branch: this.branchId, p_scope: scope };
    if (scope.checkout) {
      const result = await this.client.rpc('dexter_branch_read_checkout', args);
      if (result.error?.code !== 'PGRST202') return checked(result) as CounterSnapshot;
    }
    return checked(await this.client.rpc('dexter_branch_read_counter', args)) as CounterSnapshot;
  }
  async receipt(id: string) {
    let query = this.client.from('command_receipts').select('actor_id,result').eq('id', id);
    if (this.branchId) query = query.eq('branch_id', this.branchId);
    const row = checked(await query.maybeSingle());
    return row ? { actorId: row.actor_id, result: row.result as Result } : null;
  }
  async commit(
    revision: number,
    command: Command,
    state: StateChanges,
    result: Result,
    registerSession?: string,
  ) {
    const committed = checked(
      await this.client.rpc(this.branchId ? 'dexter_branch_commit' : 'dexter_commit', {
        ...(this.branchId ? { p_branch: this.branchId } : {}),
        p_revision: revision,
        p_command: registerSession ? { ...command, _registerSession: registerSession } : command,
        p_state: state,
        p_result: result,
      }),
    ) as Result;
    const nextRevision = committed.revision;
    const cached = this.rawCache.peek(this.cacheKey());
    if (
      typeof nextRevision === 'number' &&
      committed.status === 'accepted' &&
      nextRevision === revision + 1 &&
      cached?.snapshot?.revision === revision &&
      !cached.inflight
    ) {
      this.rawCache.update(
        this.cacheKey(),
        applyRawDelta(cached.snapshot, { revision: nextRevision, changes: state }),
      );
    } else {
      this.rawCache.invalidate(this.cacheKey());
    }
    return committed;
  }
  async security(action: string, payload: Record<string, unknown> = {}) {
    if (action === 'sync_conflict')
      return checked(
        await this.client.rpc(this.branchId ? 'dexter_branch_conflict' : 'dexter_record_conflict', {
          ...(this.branchId ? { p_branch: this.branchId } : {}),
          p_command: payload.command,
          p_message: payload.message,
        }),
      );
    return checked(
      await this.client.rpc(this.branchId ? 'dexter_branch_security' : 'dexter_security', {
        ...(this.branchId ? { p_branch: this.branchId } : {}),
        p_action: action,
        p_payload: payload,
      }),
    );
  }
  async superAdmin(action: string, payload: Record<string, unknown> = {}) {
    return checked(await this.client.rpc('dexter_superadmin', { p_action: action, p_payload: payload }));
  }
  async rate(key: string, limit = 5, seconds = 300) {
    return checked(
      await this.client.rpc('dexter_rate_limit', { p_key: key, p_limit: limit, p_seconds: seconds }),
    ) as boolean;
  }
  async createAuthUser(email: string, password: string) {
    const { data, error } = await this.client.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    return data.user.id;
  }
  async deleteAuthUser(id: string) {
    const { error } = await this.client.auth.admin.deleteUser(id);
    if (error) throw error;
  }
  async pinSession(id: string) {
    const found = await this.client.auth.admin.getUserById(id);
    if (found.error || !found.data.user?.email) throw found.error ?? new Error('Usuario no disponible.');
    const link = await this.client.auth.admin.generateLink({
      type: 'magiclink',
      email: found.data.user.email,
    });
    if (link.error || !link.data.properties) throw link.error ?? new Error('No se pudo crear la sesión.');
    const response = await this.authClient().auth.verifyOtp({
      token_hash: link.data.properties.hashed_token,
      type: 'magiclink',
    });
    if (response.error || !response.data.session)
      throw response.error ?? new Error('No se pudo iniciar sesión.');
    return response.data.session;
  }
  async signedUpload(path: string) {
    const data = checked(await this.client.storage.from('evidence').createSignedUploadUrl(path));
    return { path: data.path, token: data.token, signedUrl: data.signedUrl };
  }
  async download(path: string) {
    return checked(await this.client.storage.from('evidence').download(path));
  }
  async signedDownload(path: string) {
    return checked(await this.client.storage.from('evidence').createSignedUrl(path, 300)).signedUrl;
  }
  async finalizePhoto(from: string, to: string) {
    checked(await this.client.storage.from('evidence').copy(from, to));
    await this.client.storage.from('evidence').remove([from]);
  }
  async deletePhoto(path: string) {
    checked(await this.client.storage.from('evidence').remove([path]));
  }
  async securityAudit(actorId: string, deviceId: string, action: string, detail: string) {
    checked(
      await this.client.rpc(this.branchId ? 'dexter_branch_audit' : 'dexter_security_audit', {
        ...(this.branchId ? { p_branch: this.branchId } : {}),
        p_actor: actorId,
        p_device: deviceId,
        p_action: action,
        p_detail: detail,
      }),
    );
  }
}
