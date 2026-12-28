import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { Command, Result, Role, Snapshot } from '../domain/types.ts';
import { db, getMeta, setMeta, migrateBranchCache, type DeviceCredential } from './db.ts';
import { hasRecoveryLinkError } from './recovery.ts';
import type { Access } from '../domain/platform.ts';
import type { UnchangedSnapshot } from './incremental-sync.ts';
import { clearAdminBase } from './admin-base.ts';
import { requireGoogleProvider, signInAdminWithGoogle } from './admin-auth.ts';

export const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
export const publicKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
export const testGateway =
  import.meta.env.DEV || import.meta.env.MODE === 'e2e'
    ? (import.meta.env.VITE_TEST_GATEWAY as string | undefined)
    : undefined;
export const recoveryLinkError = typeof window !== 'undefined' && hasRecoveryLinkError(window.location);
export const supabase: SupabaseClient | null = url && publicKey ? createClient(url, publicKey) : null;
export const configured = !!((url && publicKey) || testGateway);
export class ApiError extends Error {
  constructor(
    message: string,
    public code: string,
    public status: number,
  ) {
    super(message);
  }
}
let testToken: string | undefined;
let testUserId: string | undefined;
let previewRole: Role | null = null;
export const previewReadOnlyMessage =
  'Esta vista es de consulta. Cambia a Administrador o Superadministrador para guardar cambios.';
export function setPreviewRole(role: Role | null) {
  previewRole = role;
}
export async function getActiveBranch(userId: string) {
  const tabValue =
    typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(`dexter-branch:${userId}`);
  if (tabValue) return { id: tabValue, userId };
  return getMeta<{ id: string; userId: string }>('active-branch');
}
export async function setActiveBranch(id: string, userId: string) {
  if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(`dexter-branch:${userId}`, id);
  await setMeta('active-branch', { id, userId });
}
export async function session(): Promise<Session | null> {
  if (testGateway) {
    testToken ??= await getMeta<string>('test-token');
    testUserId ??= await getMeta<string>('test-user');
    return testToken ? ({ access_token: testToken, user: { id: testUserId ?? testToken } } as Session) : null;
  }
  return (await supabase?.auth.getSession())?.data.session ?? null;
}
export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  if (
    previewRole &&
    !['snapshot', 'sync', 'history', 'quote', 'attachments/read', 'export'].includes(path.split('?')[0])
  )
    throw new ApiError(previewReadOnlyMessage, 'PREVIEW_READ_ONLY', 403);
  const current = await session();
  const selection = current ? await getActiveBranch(current.user.id) : undefined;
  const branchId = selection?.userId === current?.user.id ? selection?.id : undefined;
  const legacyDevice = await getMeta<DeviceCredential>('device');
  const register = await getMeta<LocalRegisterCredential>('local-register');
  const device =
    (register?.branchId === branchId && register?.lastUser?.id === current?.user.id ? register : undefined) ??
    (branchId ? await getMeta<DeviceCredential>(`device:${branchId}:${current?.user.id}`) : undefined) ??
    (legacyDevice && (!branchId || legacyDevice.branchId === branchId || !legacyDevice.branchId)
      ? legacyDevice
      : undefined);
  const signal = AbortSignal.timeout(15000);
  const response = await fetch(`${testGateway ?? `${url}/functions/v1/dexter`}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(publicKey ? { apikey: publicKey } : {}),
      ...(current ? { Authorization: `Bearer ${current.access_token}` } : {}),
      ...(device ? { 'X-Device-Id': device.id, 'X-Device-Token': device.token } : {}),
      ...(previewRole ? { 'X-Preview-Role': previewRole } : {}),
      ...(branchId ? { 'X-Branch-Id': branchId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  }).catch(() => {
    if (signal.aborted) throw new ApiError('El servidor tardó en responder.', 'REQUEST_TIMEOUT', 408);
    throw new ApiError('No se pudo contactar con el servidor.', 'NETWORK_ERROR', 0);
  });
  const data = await response.json().catch((error: unknown) => {
    if (signal.aborted) throw new ApiError('El servidor tardó en responder.', 'REQUEST_TIMEOUT', 408);
    if (error instanceof SyntaxError) {
      if (!response.ok) return null;
      throw new ApiError('El servidor devolvió una respuesta inesperada.', 'INVALID_RESPONSE', 502);
    }
    throw new ApiError('Se interrumpió la respuesta del servidor.', 'NETWORK_ERROR', 0);
  });
  if (!response.ok)
    throw new ApiError(
      data?.error ?? 'No se pudo completar la operación.',
      data?.code ?? 'SERVER_ERROR',
      response.status,
    );
  return data;
}
export async function loginAdmin(email: string, password: string) {
  if (testGateway) {
    const data = await api('test-login', { email, password });
    testToken = data.token;
    testUserId = data.token;
    await setMeta('test-token', testToken);
    await setMeta('test-user', testUserId);
    await setMeta('device', data.device);
    return;
  }
  const response = await supabase!.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
  if (response.error) throw response.error;
}
export async function loginGoogle() {
  if (!supabase) throw new Error('El acceso con Google necesita conexión con el negocio.');
  await requireGoogleProvider(url!, publicKey!);
  await signInAdminWithGoogle(supabase, window.location.origin);
}
interface LocalRegisterCredential extends DeviceCredential {
  branchId: string;
  confirmed: boolean;
  lastUser?: { id: string; username: string };
}

export async function localRegister() {
  return getMeta<LocalRegisterCredential>('local-register');
}

export async function registerLocalCash(branchId: string) {
  const register = await db.transaction('rw', db.meta, async () => {
    const saved = await localRegister();
    if (saved) return saved;
    const created: LocalRegisterCredential = {
      id: crypto.randomUUID(),
      token: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join(''),
      branchId,
      confirmed: false,
    };
    await setMeta('local-register', created);
    return created;
  });
  if (register.branchId !== branchId) throw new Error('Esta tablet está vinculada a otro local.');
  const [commands, photos] = await Promise.all([db.outbox.toArray(), db.photos.toArray()]);
  if (
    commands.some((entry) => entry.branchId === branchId && ['pending', 'conflict'].includes(entry.status)) ||
    photos.some((photo) => photo.branchId === branchId && photo.status === 'pending')
  )
    throw new Error('Sincroniza los registros y fotos pendientes antes de registrar la caja.');
  await api('devices/register-local', { deviceId: register.id, token: register.token });
  await setMeta('local-register', { ...register, confirmed: true });
}

export async function registerHasPending(deviceId: string) {
  const [commands, photos] = await Promise.all([db.outbox.toArray(), db.photos.toArray()]);
  return (
    commands.some(
      (entry) => entry.command.deviceId === deviceId && ['pending', 'conflict'].includes(entry.status),
    ) || photos.some((photo) => photo.registerDeviceId === deviceId && photo.status === 'pending')
  );
}

export async function loginPin(data: Record<string, unknown>) {
  const register = await localRegister();
  const username = String(data.username ?? '')
    .trim()
    .toLowerCase();
  if (
    register?.lastUser &&
    register.lastUser.username !== username &&
    (await registerHasPending(register.id))
  ) {
    throw new Error(
      'El cajero anterior debe sincronizar los registros pendientes de esta caja antes del relevo.',
    );
  }
  // Cada persona entra con su propio usuario en cualquier equipo, sin código de registro. Una tablet que
  // venía de Caja del local sigue entrando como Caja del local mientras tenga registros sin subir, para
  // que esos registros conserven su autor y su equipo; después entra con el equipo propio de cada persona.
  const usingRegister = !!register?.confirmed && (await registerHasPending(register.id));
  const device = usingRegister
    ? register
    : ((await getMeta<DeviceCredential>(`device-user:${username}`)) ??
      (await getMeta<DeviceCredential>('device')));
  const result = await api('login-pin', {
    ...data,
    username,
    deviceName: data.deviceName || deviceLabel(),
    deviceId: device?.id,
    deviceToken: device?.token,
  });
  if (
    usingRegister &&
    (!result.localRegister || result.branchId !== register.branchId || result.deviceId !== register.id)
  ) {
    throw new Error('La Caja del local no está disponible. Vuelve a intentar con conexión.');
  }
  if (result.branchId) await setActiveBranch(result.branchId, result.profile.id);
  if (usingRegister) {
    await setMeta('local-register', { ...register, lastUser: { id: result.profile.id, username } });
  } else if (register?.lastUser) {
    await setMeta('local-register', { ...register, lastUser: undefined });
  }
  if (testGateway) {
    testToken = result.session.access_token;
    testUserId = result.profile.id;
    await setMeta('test-token', testToken);
    await setMeta('test-user', testUserId);
  } else {
    const saved = await supabase!.auth.setSession(result.session);
    if (saved.error) throw saved.error;
  }
  if (result.deviceToken) {
    await saveDeviceCredential({ id: result.deviceId, token: result.deviceToken });
    await setMeta(`device-user:${username}`, { id: result.deviceId, token: result.deviceToken });
  }
  return result;
}

/** Nombre sencillo del equipo para la lista de Dispositivos. */
function deviceLabel() {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (/iPad|Tablet/i.test(agent) || (/Android/i.test(agent) && !/Mobile/i.test(agent))) return 'Tablet';
  if (/iPhone|Android|Mobile/i.test(agent)) return 'Celular';
  return 'Computador';
}
export async function saveDeviceCredential(device: DeviceCredential) {
  const user = (await session())?.user;
  const selection = user ? await getActiveBranch(user.id) : undefined;
  const credential = {
    ...device,
    userId: user?.id,
    branchId: selection?.userId === user?.id ? selection?.id : undefined,
  };
  await setMeta('device', credential);
  if (credential.branchId && user) await setMeta(`device:${credential.branchId}:${user.id}`, credential);
}
export async function ensureBranch(): Promise<Access> {
  const access = await api<Access>('access');
  if (!(await getMeta('branch-cache-migrated'))) await migrateBranchCache(access.legacyBranchId);
  const user = (await session())!.user;
  const saved = await getActiveBranch(user.id);
  const device = await getMeta<DeviceCredential>('device');
  const branch =
    access.branches.find((b) => saved?.userId === user.id && b.id === saved.id) ??
    access.branches.find((b) => b.id === device?.branchId) ??
    access.branches.find((b) => b.id === access.legacyBranchId) ??
    access.branches[0];
  if (!branch)
    throw new ApiError('Aún no tienes locales asignados. Contacta al desarrollador.', 'NO_BRANCHES', 403);
  await setActiveBranch(branch.id, user.id);
  if (device && !device.branchId && branch.id === access.legacyBranchId) await saveDeviceCredential(device);
  return access;
}
export async function logout(localOnly = false) {
  setPreviewRole(null);
  testToken = undefined;
  testUserId = undefined;
  await setMeta('test-token', null);
  await setMeta('test-user', null);
  await clearAdminBase().catch(() => {});
  if (supabase) {
    const { error } = await supabase.auth.signOut({ scope: localOnly ? 'local' : 'global' });
    if (error) throw error;
  }
}
export async function sendCommands(commands: Command[]): Promise<{ results: Result[]; serverAt: string }> {
  return api('commands', { commands });
}
export async function snapshot(revision?: number): Promise<Snapshot | UnchangedSnapshot> {
  const current = await session();
  const queued = current
    ? (await db.outbox.where('actorId').equals(current.user.id).toArray()).filter(
        (entry) => entry.status === 'pending' || entry.status === 'conflict',
      )
    : [];
  return api(`snapshot${revision === undefined ? '' : `?since=${revision}`}`, {
    protocol: 6,
    pendingCommandIds: queued.map((entry) => entry.id),
    pendingConfigVersions: [...new Set(queued.map((entry) => entry.command.configVersion))],
  });
}
