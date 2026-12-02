import type { Session, SupabaseClient } from '@supabase/supabase-js';
import type { Command, Device, Profile, Result, State } from '../domain/types.ts';
import type { CounterScope, StateChanges } from './counter-state.ts';
import {
  applyRawDelta,
  changedIds,
  RAW_CACHE_TTL_MS,
  createRawCacheStore,
  type RawCacheStore,
  type RawDelta,
  type RawSnapshot,
} from './raw-cache.ts';
export interface DeviceSecret extends Device {
  tokenHash: string;
}
export interface AuthIdentity {
  id: string;
  aal: 'aal1' | 'aal2';
  sessionId?: string;
}
export interface Backend {
  readonly branchId?: string;
  forBranch(branchId: string): Backend;
  platform(actorId: string, action: string, payload?: Record<string, unknown>): Promise<any>;
  verifyUser(token: string): Promise<AuthIdentity | null>;
  profile(id: string): Promise<Profile | null>;
  profiles(): Promise<Profile[]>;
  saveProfile(profile: Profile): Promise<void>;
  devices(): Promise<DeviceSecret[]>;
  saveDevice(device: DeviceSecret): Promise<void>;
  setPrimary(id: string): Promise<void>;
  loadSync?(since: number): Promise<{ state: State; revision: number; changedIds: Record<string, string[]> }>;
  loadHistory?(
    before?: number,
    limit?: number,
  ): Promise<{
    audit: State['audit'];
    parameters: State['parameters'];
    nextBefore?: number;
  }>;
  load(): Promise<{ state: State; revision: number }>;
  loadCounter(scope: CounterScope): Promise<{ state: StateChanges; revision: number }>;
  revision(): Promise<number>;
  receipt(id: string): Promise<{ actorId: string; result: Result } | null>;
  commit(revision: number, command: Command, state: StateChanges, result: Result): Promise<Result>;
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
    if (this.branchId) return (await this.profiles()).find((p: Profile) => p.id === id) ?? null;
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
  async devices() {
    let query = this.client.from('devices').select('*');
    if (this.branchId) query = query.eq('branch_id', this.branchId);
    return checked(await query).map((d: any) => ({
      id: d.id,
      userId: d.user_id,
      name: d.name,
      active: d.active,
      primary: d.is_primary,
      tokenHash: d.token_hash,
      lastSeen: d.last_seen,
      branchId: d.branch_id,
    }));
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
  private async readRawState(): Promise<RawSnapshot> {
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
  private async rawSnapshot(): Promise<RawSnapshot> {
    const targetRevision = await this.revision();
    const entry = this.rawCache.peek(this.cacheKey());
    const usable =
      !!entry?.snapshot &&
      Date.now() - entry.loadedAt <= RAW_CACHE_TTL_MS &&
      entry.snapshot.revision <= targetRevision;
    return this.rawCache.resolve(this.cacheKey(), async (previous) => {
      if (usable && previous) {
        if (previous.revision === targetRevision) return previous;
        const delta = await this.readRawDelta(previous.revision);
        if (delta.revision < previous.revision) return this.readRawState();
        return applyRawDelta(previous, delta);
      }
      return this.readRawState();
    });
  }
  private async enrich(raw: RawSnapshot) {
    const state = JSON.parse(JSON.stringify(raw.state)) as State;
    const uploads = await this.security('media_list');
    state.attachments = state.attachments.map((a: any) => ({
      ...a,
      ...uploads.find((u: any) => u.id === a.id),
    }));
    const dispatch = await this.security('notification_status');
    state.notifications = state.notifications.map((n: any) => ({
      ...n,
      ...dispatch.find((d: any) => d.id === n.id),
    }));
    return { state, revision: raw.revision };
  }
  async load() {
    return this.enrich(await this.rawSnapshot());
  }
  async loadSync(since: number) {
    let raw = await this.rawSnapshot();
    let delta: RawDelta = { revision: raw.revision };
    for (let attempt = 0; attempt < 2 && raw.revision > since; attempt++) {
      delta = await this.readRawDelta(Math.min(raw.revision, since));
      if (delta.revision < raw.revision) {
        raw = await this.rawSnapshot();
        continue;
      }
      if (delta.revision > raw.revision) raw = applyRawDelta(raw, delta);
      break;
    }
    const state = await this.enrich(raw);
    const ids = changedIds(delta);
    return { ...state, changedIds: ids, deleted: delta.deleted ?? [] };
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
  async loadCounter(scope: CounterScope) {
    return checked(
      await this.client.rpc('dexter_branch_read_counter', {
        p_branch: this.branchId,
        p_scope: scope,
      }),
    ) as { state: StateChanges; revision: number };
  }
  async receipt(id: string) {
    let query = this.client.from('command_receipts').select('actor_id,result').eq('id', id);
    if (this.branchId) query = query.eq('branch_id', this.branchId);
    const row = checked(await query.maybeSingle());
    return row ? { actorId: row.actor_id, result: row.result as Result } : null;
  }
  async commit(revision: number, command: Command, state: StateChanges, result: Result) {
    const committed = checked(
      await this.client.rpc(this.branchId ? 'dexter_branch_commit' : 'dexter_commit', {
        ...(this.branchId ? { p_branch: this.branchId } : {}),
        p_revision: revision,
        p_command: command,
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
