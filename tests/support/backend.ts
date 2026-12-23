import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import type { Session } from '@supabase/supabase-js';
import { isStoredId, type AuthIdentity, type Backend, type DeviceSecret } from '../../src/server/backend.ts';
import type { CounterScope, CounterSnapshot, StateChanges } from '../../src/server/counter-state.ts';
import {
  COLLECTIONS,
  type Attachment,
  type Command,
  type Profile,
  type Result,
  type State,
} from '../../src/domain/types.ts';
import { sha256, pinHash } from '../../src/server/crypto.ts';
import { admin, other, cashier, support, owner, ids, fixture } from './fixture.ts';
import { PgliteSupabase } from './supabase-pglite.ts';
export class PgBackend implements Backend {
  async deletePhoto(path: string) {
    this.files.delete(path);
  }
  files = new Map<string, Blob>();
  tokens = new Map<string, AuthIdentity>();
  constructor(
    public db: PGlite,
    public readonly branchId?: string,
  ) {}
  forBranch(branchId: string): PgBackend {
    const scoped = new PgBackend(this.db, branchId);
    scoped.files = this.files;
    scoped.tokens = this.tokens;
    return scoped;
  }
  async platform(actorId: string, action: string, payload: Record<string, unknown> = {}) {
    return (
      await this.db.query<any>('select public.dexter_platform($1,$2,$3) as value', [actorId, action, payload])
    ).rows[0].value;
  }
  static async create(options: { beforeMigration?: string } = {}) {
    const db = new PGlite();
    await db.exec(
      `create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key,email text);create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);grant usage on schema public to service_role;`,
    );
    const migrations = new URL('../../supabase/migrations/', import.meta.url);
    for (const file of (await readdir(migrations))
      .filter((f) => f.endsWith('.sql') && (!options.beforeMigration || f < options.beforeMigration))
      .sort())
      await db.exec(await readFile(new URL(file, migrations), 'utf8'));
    const b = new PgBackend(db);
    for (const a of [
      admin,
      other,
      { ...admin, id: ids.third, name: 'Tercer administrador' },
      cashier,
      support,
      owner,
    ]) {
      await db.query('insert into auth.users(id,email)values($1,$2)', [a.id, `${a.id}@test.invalid`]);
      await b.saveProfile({
        id: a.id,
        name: a.name,
        username: a.role === 'admin' ? undefined : a.username,
        role: a.role,
        active: true,
      });
      b.tokens.set(a.id, {
        id: a.id,
        aal: a.aal,
        ...(a.id === owner.id ? { sessionId: owner.deviceId } : {}),
      });
    }
    await db.query(
      'insert into private.superadmin_access(email, user_id, claimed_at) values($1, $2, now())',
      ['owner@test.invalid', owner.id],
    );
    await db.query('update private.businesses set owner_id=$1', [admin.id]);
    await db.exec(
      'insert into private.branch_members(branch_id,user_id,role,active) select private.legacy_branch(),id,role,active from public.profiles where id not in(select user_id from private.superadmin_access)',
    );
    for (const d of [
      { id: ids.device, userId: cashier.id, primary: true },
      { id: ids.remote, userId: admin.id, primary: false },
      { id: ids.supportDevice, userId: support.id, primary: false },
    ])
      await b.saveDevice({
        ...d,
        name: 'Dispositivo de prueba',
        active: true,
        tokenHash: await sha256('test-device-token'),
      });
    const state = fixture();
    for (const key of COLLECTIONS) {
      for (const item of state[key])
        await db.query(
          `insert into public.${key}(id,data)values($1,$2)on conflict(id)do update set data=excluded.data`,
          [item.id, item],
        );
    }
    await b.security('staff_set', {
      userId: cashier.id,
      salt: 'test-salt',
      hash: await pinHash('123456', 'test-salt'),
    });
    return b;
  }
  async verifyUser(t: string) {
    return this.tokens.get(t) ?? null;
  }
  async profile(id: string) {
    if (this.branchId) {
      if (!isStoredId(id)) return null;
      try {
        return (
          (
            await this.db.query<{ value: Profile | null }>(
              'select public.dexter_branch_profile($1,$2) as value',
              [this.branchId, id],
            )
          ).rows[0].value ?? null
        );
      } catch (error) {
        // Bases anteriores a la migración: igual que el gateway, se lee todo el equipo.
        if ((error as { code?: string }).code !== '42883') throw error;
      }
    }
    return (await this.profiles()).find((p) => p.id === id) ?? null;
  }
  async profiles() {
    if (this.branchId)
      return (await this.db.query<any>('select public.dexter_branch_profiles($1) as value', [this.branchId]))
        .rows[0].value as Profile[];
    const r = await this.db.query<any>(
      'select id,name,username,role,active,permissions from public.profiles',
    );
    return r.rows as Profile[];
  }
  async saveProfile(p: Profile) {
    if (this.branchId) {
      await this.db.query('select public.dexter_branch_profile_save($1,$2)', [this.branchId, p]);
      return;
    }
    await this.db.query(
      'insert into public.profiles(id,name,username,role,active,permissions)values($1,$2,$3,$4,$5,$6)on conflict(id)do update set name=excluded.name,username=excluded.username,role=excluded.role,active=excluded.active,permissions=excluded.permissions',
      [p.id, p.name, p.username ?? null, p.role, p.active, p.permissions ?? {}],
    );
  }
  async device(id: unknown) {
    if (!isStoredId(id)) return null;
    return (await this.devices({ id })).find((d) => d.id === id) ?? null;
  }
  async devices(filter?: Parameters<Backend['devices']>[0]) {
    return (
      await this.db.query<DeviceSecret>(
        `select id,branch_id as "branchId",user_id as "userId",to_jsonb(devices)->>'register_authorized_by' as "registerAuthorizedBy",name,active,is_primary as primary,token_hash as "tokenHash" from public.devices
         where ($1::uuid is null or branch_id=$1) and ($2::uuid is null or id=$2) and ($3::uuid is null or user_id=$3)`,
        [
          this.branchId ?? null,
          filter && 'id' in filter ? filter.id : null,
          filter && 'userId' in filter ? filter.userId : null,
        ],
      )
    ).rows;
  }
  async saveDevice(d: DeviceSecret) {
    await this.db.query(
      'insert into public.devices(id,user_id,name,active,is_primary,token_hash,branch_id)values($1,$2,$3,$4,$5,$6,coalesce($7,private.legacy_branch()))on conflict(id)do update set user_id=excluded.user_id,name=excluded.name,active=excluded.active,is_primary=excluded.is_primary,token_hash=excluded.token_hash,branch_id=excluded.branch_id',
      [d.id, d.userId, d.name, d.active, d.primary, d.tokenHash, this.branchId ?? null],
    );
  }
  async setPrimary(id: string) {
    await this.security('device_primary', { id });
  }
  // Las pruebas de navegador ejercitan las mismas lecturas acotadas que la función publicada.
  private reader() {
    const backend = new PgliteSupabase(this.db).backend();
    return this.branchId ? backend.forBranch(this.branchId) : backend;
  }
  async loadAdminDelta(since: number, revision: number) {
    return this.reader().loadAdminDelta!(since, revision);
  }
  async loadQuote(orderId: string, codes: string[]) {
    return this.reader().loadQuote!(orderId, codes);
  }
  async loadShiftPreview(shiftId: unknown, closing: boolean) {
    return this.reader().loadShiftPreview!(shiftId, closing);
  }
  async loadSync(since: number) {
    return (
      await this.db.query<any>('select public.dexter_branch_read_sync($1,$2) as value', [
        this.branchId,
        since,
      ])
    ).rows[0].value;
  }
  async loadHistory(before?: number, limit = 100) {
    return (
      await this.db.query<any>('select public.dexter_branch_read_history($1,$2,$3) as value', [
        this.branchId,
        before ?? null,
        limit,
      ])
    ).rows[0].value;
  }
  async attachment(id: unknown) {
    if (!isStoredId(id)) return { flavorImage: false };
    try {
      const found = (
        await this.db.query<{ value: { attachment: Attachment; flavorImage: boolean } | null }>(
          'select public.dexter_branch_attachment(coalesce($1,private.legacy_branch()),$2) as value',
          [this.branchId ?? null, id],
        )
      ).rows[0].value;
      return found ?? { flavorImage: false };
    } catch (error) {
      // Bases anteriores a la migración: igual que el gateway, se lee el estado completo.
      if ((error as { code?: string }).code !== '42883') throw error;
    }
    const { state } = await this.load();
    return {
      attachment: state.attachments.find((a) => a.id === id),
      flavorImage: state.flavors.some((f) => f.imageId === id),
    };
  }
  async load(_options?: { enrich?: boolean }) {
    const raw = (
      await this.db.query<{ value: { state: State; revision: number } }>(
        'select public.dexter_branch_read_state(coalesce($1,private.legacy_branch()))as value',
        [this.branchId ?? null],
      )
    ).rows[0].value;
    const uploads = await this.security('media_list');
    raw.state.attachments = raw.state.attachments.map((a) => ({
      ...a,
      ...uploads.find((u: any) => u.id === a.id),
    }));
    return raw;
  }
  async revision() {
    return (await this.security('revision')).revision as number;
  }
  async loadCounter(scope: CounterScope) {
    const read = async (name: string) =>
      (
        await this.db.query<{ value: CounterSnapshot }>(
          `select public.${name}(coalesce($1,private.legacy_branch()),$2) as value`,
          [this.branchId ?? null, scope],
        )
      ).rows[0].value;
    if (scope.checkout) {
      try {
        return await read('dexter_branch_read_checkout');
      } catch (error) {
        if ((error as { code?: string }).code !== '42883') throw error;
      }
    }
    return read('dexter_branch_read_counter');
  }
  async receipt(id: string) {
    const r = await this.db.query<any>(
      'select actor_id as "actorId",result from public.command_receipts where id=$1 and branch_id=coalesce($2,private.legacy_branch())',
      [id, this.branchId ?? null],
    );
    return r.rows[0] ?? null;
  }
  async commit(
    revision: number,
    command: Command,
    state: StateChanges,
    result: Result,
    registerSession?: string,
  ) {
    return (
      await this.db.query<{ value: Result }>(
        'select public.dexter_branch_commit(coalesce($5,private.legacy_branch()),$1,$2,$3,$4)as value',
        [
          revision,
          registerSession ? { ...command, _registerSession: registerSession } : command,
          state,
          result,
          this.branchId ?? null,
        ],
      )
    ).rows[0].value;
  }
  async security(action: string, payload: Record<string, unknown> = {}) {
    if (action === 'sync_conflict') {
      await this.db.query(
        'select public.dexter_branch_conflict(coalesce($3,private.legacy_branch()),$1,$2)',
        [payload.command, payload.message, this.branchId ?? null],
      );
      return null;
    }
    return (
      await this.db.query<any>(
        'select public.dexter_branch_security(coalesce($3,private.legacy_branch()),$1,$2)as value',
        [action, payload, this.branchId ?? null],
      )
    ).rows[0].value;
  }
  async superAdmin(action: string, payload: Record<string, unknown> = {}) {
    return (await this.db.query<any>('select public.dexter_superadmin($1,$2) as value', [action, payload]))
      .rows[0].value;
  }
  async rate(key: string, limit = 5, seconds = 300) {
    return (
      await this.db.query<any>('select public.dexter_rate_limit($1,$2,$3)as value', [key, limit, seconds])
    ).rows[0].value;
  }
  async createAuthUser(email: string, _password: string) {
    const id = crypto.randomUUID();
    await this.db.query('insert into auth.users(id,email)values($1,$2)', [id, email]);
    return id;
  }
  async deleteAuthUser(id: string) {
    await this.db.query('delete from auth.users where id=$1', [id]);
  }
  async pinSession(id: string) {
    const sessionId = crypto.randomUUID();
    this.tokens.set(sessionId, { id, aal: 'aal1', sessionId });
    return {
      access_token: sessionId,
      refresh_token: 'test-refresh',
      token_type: 'bearer',
      expires_in: 3600,
      user: { id },
    } as Session;
  }
  async signedUpload(path: string) {
    return { path, token: 'test-upload', signedUrl: `http://127.0.0.1:5180/test-upload/${path}` };
  }
  async download(path: string) {
    const found = this.files.get(path);
    if (!found) throw new Error('Archivo no encontrado');
    return found;
  }
  async signedDownload(path: string) {
    return `http://127.0.0.1:5180/test-files/${encodeURIComponent(path)}`;
  }
  async finalizePhoto(from: string, to: string) {
    if (this.files.has(to)) throw new Error('La fotografía definitiva ya existe');
    this.files.set(to, await this.download(from));
    this.files.delete(from);
  }
  async securityAudit(actorId: string, deviceId: string, action: string, detail: string) {
    await this.db.query(
      'select public.dexter_branch_audit(coalesce($5,private.legacy_branch()),$1,$2,$3,$4)',
      [actorId, deviceId, action, detail, this.branchId ?? null],
    );
  }
}
