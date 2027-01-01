import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../src/domain/types.ts';
import { createGateway } from '../src/server/gateway.ts';
import { pinHash, sha256 } from '../src/server/crypto.ts';
import { settleUnchanged } from '../src/lib/incremental-sync.ts';
import type { Snapshot } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { PgliteSupabase } from './support/supabase-pglite.ts';
import { NOW, admin, cashier, cmd, ids, owner, support } from './support/fixture.ts';

// Estas pruebas pasan por el SupabaseBackend real (el del Edge Function) sobre PGlite con todas las
// migraciones, y cuentan lo que la base le devuelve al gateway en cada solicitud.
let db: PgBackend, client: PgliteSupabase, branch: string;
let gateway: ReturnType<typeof createGateway>;
const sessions = new Map<string, string>();

beforeAll(async () => {
  db = await PgBackend.create();
  client = new PgliteSupabase(db.db);
  branch = (await db.platform(admin.id, 'access')).legacyBranchId;
  gateway = createGateway({ backend: client.backend(), allowedOrigins: [], now: () => new Date(NOW) });
  for (const actor of [cashier, support, admin, owner]) sessions.set(actor.id, client.token(actor.id));
}, 60000);
afterAll(async () => db?.db.close());

async function call(
  actor: Actor,
  path: string,
  options: {
    body?: unknown;
    device?: string | null;
    key?: string;
    bearer?: string;
    branchId?: string | null;
  } = {},
) {
  const device = options.device === undefined ? actor.deviceId : options.device;
  client.calls.length = 0;
  const response = await gateway(
    new Request('http://localhost/dexter/' + path, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + (options.bearer ?? sessions.get(actor.id)),
        ...(options.branchId === null ? {} : { 'x-branch-id': options.branchId ?? branch }),
        'content-type': 'application/json',
        ...(device ? { 'x-device-id': device, 'x-device-token': options.key ?? 'test-device-token' } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  );
  return { status: response.status, body: await response.json(), reads: client.reads() };
}
/** Cada lectura una vez por solicitud. La revisión se lee dos veces en un sync con cambios: fijarla
 * podría dejar inservible una caché que otra solicitud acaba de adelantar, y cuesta 18 bytes. */
function expectEachReadOnce(names: string[]) {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [name, times] of counts)
    expect(times, name).toBeLessThanOrEqual(name === 'dexter_branch_security:revision' ? 2 : 1);
}
const revision = async () => (await db.forBranch(branch).revision()) as number;
const poll = async (actor: Actor, options: Parameters<typeof call>[2] = {}) =>
  call(actor, 'sync?since=' + (await revision()), options);

describe('sondeo sin cambios', () => {
  it('lee solo la persona y el equipo de la solicitud, sin importar cuántos haya en el local', async () => {
    const before = new Map<string, number>();
    for (const actor of [cashier, support, admin]) {
      const { status, body, reads } = await poll(actor);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.unchanged).toBe(true);
      expect(reads.names).not.toContain('dexter_branch_profiles');
      expect(reads.names).not.toContain('devices:all');
      expect(reads.names.filter((name) => name === 'devices:one')).toHaveLength(1);
      expect(reads.names.filter((name) => name === 'dexter_branch_profile')).toHaveLength(1);
      // Antes eran 7 lecturas y unos 11,6 KB con 25 equipos; ahora un sondeo queda por debajo de 2 KB.
      expect(reads.bytes).toBeLessThan(2000);
      before.set(actor.id, reads.bytes);
    }
    const hash = await sha256('test-device-token');
    for (let i = 0; i < 30; i++)
      await db.forBranch(branch).saveDevice({
        id: crypto.randomUUID(),
        userId: [cashier.id, support.id, admin.id][i % 3],
        name: 'Equipo adicional',
        active: i % 4 !== 0,
        primary: false,
        tokenHash: hash,
      });
    for (let i = 0; i < 10; i++) {
      const id = crypto.randomUUID();
      await db.db.query('insert into auth.users(id,email) values($1,$2)', [id, `${id}@test.invalid`]);
      await db.forBranch(branch).saveProfile({ id, name: 'Persona ' + i, role: 'apoyo', active: true });
    }
    for (const actor of [cashier, support, admin]) {
      const { reads } = await poll(actor);
      // Solo puede variar el número de revisión, que ganó dígitos con los cambios de arriba.
      expect(reads.bytes - before.get(actor.id)!).toBeLessThanOrEqual(4);
    }
  });

  it('la reserva de pedido valida al equipo con las mismas lecturas puntuales', async () => {
    const order = await call(cashier, 'commands', {
      body: {
        commands: [
          cmd(
            'create_order',
            {
              lines: [{ flavorId: ids.flavor, sizeId: '00000000-0000-4000-8000-000000000016', quantity: 1 }],
            },
            cashier,
            { branchId: branch },
          ),
        ],
      },
    });
    expect(order.body.results[0].status, JSON.stringify(order.body)).toBe('accepted');
    const lease = await call(cashier, 'order-lease', {
      body: { orderId: order.body.results[0].referenceId, action: 'acquire' },
    });
    expect(lease.body.allowed).toBe(true);
    expect(lease.reads.names).not.toContain('devices:all');
    expect(lease.reads.names).not.toContain('dexter_branch_profiles');
    expect(lease.reads.bytes).toBeLessThan(2000);
  });
});

describe('respuesta sin cambios', () => {
  it('omite local, accesos y persona solo si el cliente ya tiene la misma huella', async () => {
    const full = await poll(cashier);
    expect(full.body).toMatchObject({
      unchanged: true,
      actor: { id: cashier.id, deviceId: cashier.deviceId },
      branch: { id: branch },
      access: { legacyBranchId: branch },
      accessTag: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    const tag = full.body.accessTag;
    const lite = await call(cashier, `sync?since=${await revision()}&tag=${tag}`);
    expect(lite.body).toEqual({
      unchanged: true,
      revision: full.body.revision,
      accessTag: tag,
      serverAt: expect.any(String),
    });
    expect(JSON.stringify(lite.body).length).toBeLessThan(120);
    expect(JSON.stringify(full.body).length).toBeGreaterThan(600);
    // Otra persona en el mismo local tiene otra huella.
    expect((await call(support, `sync?since=${await revision()}&tag=${tag}`)).body.actor.id).toBe(support.id);
    // Si cambia algo de lo que describe la huella, vuelve completo aunque la revisión no cambie.
    await db.db.query('update private.branches set name=$2 where id=$1', [branch, 'Local renombrado']);
    try {
      const renamed = await call(cashier, `sync?since=${await revision()}&tag=${tag}`);
      expect(renamed.body.branch.name).toBe('Local renombrado');
      expect(renamed.body.accessTag).not.toBe(tag);
    } finally {
      await db.db.query('update private.branches set name=$2 where id=$1', [branch, full.body.branch.name]);
    }
    await db.db.query("update private.branch_members set role='apoyo' where user_id=$1 and branch_id=$2", [
      cashier.id,
      branch,
    ]);
    try {
      const demoted = await call(cashier, `sync?since=${await revision()}&tag=${tag}`);
      expect(demoted.body.actor.role).toBe('apoyo');
    } finally {
      await db.db.query(
        "update private.branch_members set role='encargado' where user_id=$1 and branch_id=$2",
        [cashier.id, branch],
      );
    }
  });

  it('el cliente entiende la respuesta de un servidor anterior y la del nuevo', async () => {
    const { body } = await call(cashier, 'snapshot', { body: {} });
    const current = body as Snapshot;
    const renamed = { ...current.branch!, name: 'Otro nombre' };
    // Servidor anterior: siempre trae persona, local y accesos, sin huella.
    const old = settleUnchanged(
      current,
      {
        unchanged: true,
        revision: 1,
        serverAt: NOW,
        actor: current.actor,
        access: current.access,
        branch: renamed,
      },
      'huella-vieja',
    );
    expect(old).toMatchObject({
      reload: false,
      tag: undefined,
      snapshot: { branch: { name: 'Otro nombre' } },
    });
    // Servidor nuevo con todo: se guarda su huella.
    const fresh = settleUnchanged(
      current,
      {
        unchanged: true,
        revision: 1,
        serverAt: NOW,
        actor: current.actor,
        access: current.access,
        branch: current.branch,
        accessTag: 'abc',
      },
      undefined,
    );
    expect(fresh).toMatchObject({ reload: false, tag: 'abc' });
    // Respuesta corta: nada cambia y se conserva la huella.
    const lite = settleUnchanged(
      current,
      { unchanged: true, revision: 1, serverAt: NOW, accessTag: 'abc' },
      'abc',
    );
    expect(lite).toEqual({ reload: false, snapshot: current, tag: 'abc' });
    // Otra persona o rol: se vuelve a consultar todo, como antes.
    expect(
      settleUnchanged(
        current,
        { unchanged: true, revision: 1, serverAt: NOW, actor: { ...current.actor, role: 'apoyo' } },
        'abc',
      ),
    ).toEqual({ reload: true });
  });
});

describe('sync con cambios', () => {
  it('lee cada lista una sola vez y solo los equipos de la persona', async () => {
    const since = await revision();
    await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
    await db.db.query(
      `update public.flavors set data=jsonb_set(data,'{name}','"Nombre nuevo"'),
       revision=(select revision from private.branch_runtime where branch_id=$1) where id=$2`,
      [branch, ids.flavor],
    );
    for (const actor of [cashier, support, admin]) {
      const { status, body, reads } = await call(actor, 'sync?since=' + since);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.delta).toBe(true);
      const count = (name: string) => reads.names.filter((item) => item === name).length;
      expect(count('dexter_branch_profiles')).toBe(1);
      expect(count('devices:all')).toBe(1);
      expect(count('devices:one')).toBe(1);
      expectEachReadOnce(reads.names);
      // Ninguna foto cambió: no se consulta el estado de subida de ninguna.
      expect(reads.names).not.toContain('dexter_branch_security:media_list');
      expect(reads.names).not.toContain('dexter_branch_media');
      // Los empleados siguen recibiendo solo sus equipos; el admin, todos menos el privado.
      expect(body.devices.length).toBeGreaterThan(0);
      if (actor.role !== 'admin')
        expect(body.devices.every((device: { userId?: string }) => device.userId === actor.id)).toBe(true);
      else
        expect(body.devices.some((device: { userId?: string }) => device.userId === cashier.id)).toBe(true);
    }
  });

  it('completa solo las fotos que cambiaron con su estado de subida', async () => {
    const photo = crypto.randomUUID();
    const registered = await call(cashier, 'commands', {
      body: {
        commands: [
          cmd(
            'register_attachment',
            { id: photo, name: 'foto.jpg', mime: 'image/jpeg', size: 1000 },
            cashier,
            { branchId: branch },
          ),
        ],
      },
    });
    expect(registered.body.results[0].status, JSON.stringify(registered.body)).toBe('accepted');
    const since = await revision();
    await db.security('media_set', {
      id: photo,
      path: `${cashier.id}/${photo}.jpg`,
      size: 1000,
      mime: 'image/jpeg',
      sha256: 'f'.repeat(64),
    });
    for (const actor of [cashier, admin]) {
      const { body, reads } = await call(actor, 'sync?since=' + since);
      expect(body.changes.attachments).toEqual([
        expect.objectContaining({ id: photo, status: 'uploaded', name: 'foto.jpg' }),
      ]);
      expect(reads.names).not.toContain('dexter_branch_security:media_list');
      expect(reads.names.filter((name) => name === 'dexter_branch_media')).toHaveLength(1);
      expectEachReadOnce(reads.names);
    }
  });
});

describe('las reglas de acceso no cambian', () => {
  it('un equipo desactivado cierra la sesión del equipo', async () => {
    const id = crypto.randomUUID();
    await db.forBranch(branch).saveDevice({
      id,
      userId: support.id,
      name: 'Celular retirado',
      active: false,
      primary: false,
      tokenHash: await sha256('test-device-token'),
    });
    const revoked = await poll(support, { device: id });
    expect(revoked.status).toBe(403);
    expect(revoked.body.code).toBe('DEVICE_REVOKED');
  });

  it('rechaza equipos ajenos, de otro local, con otra clave o con un identificador inválido', async () => {
    expect((await poll(support, { device: cashier.deviceId })).body.code).toBe('DEVICE_REQUIRED');
    expect((await poll(cashier, { key: 'otra-clave' })).body.code).toBe('DEVICE_REQUIRED');
    expect((await poll(cashier, { device: crypto.randomUUID() })).body.code).toBe('DEVICE_REQUIRED');
    const invalid = await poll(cashier, { device: 'no-es-un-equipo' });
    expect(invalid.status).toBe(403);
    expect(invalid.body.code).toBe('DEVICE_REQUIRED');
    expect((await poll(cashier, { device: null })).body.code).toBe('DEVICE_REQUIRED');
    const business = (await db.platform(admin.id, 'access')).businesses[0].id;
    const other = (await db.platform(admin.id, 'branch_create', {
      businessId: business,
      name: 'Otra sede',
      city: 'Cali',
      status: 'active',
    })) as { id: string };
    const foreign = crypto.randomUUID();
    await db.forBranch(other.id).saveDevice({
      id: foreign,
      userId: admin.id,
      name: 'Equipo de otra sede',
      active: true,
      primary: false,
      tokenHash: await sha256('test-device-token'),
    });
    // El admin tiene acceso a ambos locales, pero el equipo solo vale en el suyo.
    expect((await poll(admin, { device: foreign })).body.code).toBe('DEVICE_REQUIRED');
    // Sin X-Branch-Id el local sale del equipo de la solicitud, como antes, y esa misma lectura
    // sirve para validarlo.
    const byDevice = await call(admin, 'snapshot', { body: {}, device: foreign, branchId: null });
    expect(byDevice.status, JSON.stringify(byDevice.body)).toBe(200);
    expect(byDevice.body.actor.branchId).toBe(other.id);
    expect(byDevice.reads.names.filter((name) => name === 'devices:one')).toHaveLength(1);
  });

  it('un usuario desactivado en el local o en general queda bloqueado', async () => {
    await db.db.query('update private.branch_members set active=false where user_id=$1 and branch_id=$2', [
      support.id,
      branch,
    ]);
    const local = await poll(support);
    expect(local.status).toBe(403);
    expect(local.body.code).toBe('USER_REVOKED');
    await db.db.query('update private.branch_members set active=true where user_id=$1 and branch_id=$2', [
      support.id,
      branch,
    ]);
    expect((await poll(support)).status).toBe(200);
    await db.db.query('update public.profiles set active=false where id=$1', [support.id]);
    const global = await poll(support);
    expect(global.status).toBe(403);
    expect(global.body.code).toBe('USER_REVOKED');
    await db.db.query('update public.profiles set active=true where id=$1', [support.id]);
  });

  it('conserva el PIN temporal: lo marca en la persona y solo deja consultar', async () => {
    await db.security('staff_set', {
      userId: support.id,
      salt: 'temporal',
      hash: await pinHash('111111', 'temporal'),
      requiresPinChange: true,
    });
    const polled = await call(support, 'snapshot', { body: {} });
    expect(polled.status).toBe(200);
    expect(polled.body.actor.requiresPinChange).toBe(true);
    const blocked = await call(support, 'order-lease', {
      body: { orderId: crypto.randomUUID(), action: 'acquire' },
    });
    expect(blocked.body.code).toBe('PIN_CHANGE_REQUIRED');
    await db.security('staff_set', {
      userId: support.id,
      salt: 'test-salt',
      hash: await pinHash('123456', 'test-salt'),
    });
  });

  it('el superadministrador entra con su sesión verificada y sin equipo de caja', async () => {
    const first = await poll(owner, { device: null });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.actor).toMatchObject({ superAdmin: true, primary: false });
    const sessionDevice = first.body.actor.deviceId;
    const again = await poll(owner, { device: null });
    expect(again.body.actor.deviceId).toBe(sessionDevice);
    expect(again.reads.names).not.toContain('devices:upsert');
    expect(again.reads.names).not.toContain('devices:all');
    await db.db.query('update public.devices set active=false where id=$1', [sessionDevice]);
    const closed = await poll(owner, { device: null });
    expect(closed.status).toBe(403);
    expect(closed.body.error).toContain('La sesión privada no está disponible');
    await db.db.query('update public.devices set active=true where id=$1', [sessionDevice]);
  });

  it('Caja del local sigue ligada a la sesión del cajero que ingresó con PIN', async () => {
    const register = crypto.randomUUID(),
      key = 'cd'.repeat(32);
    await db.db.query(
      'insert into public.devices(id,branch_id,register_authorized_by,name,token_hash) values($1,$2,$3,$4,$5)',
      [register, branch, admin.id, 'Caja del local', await sha256(key)],
    );
    const login = await call(cashier, 'login-pin', {
      body: { username: 'caja', pin: '123456', deviceId: register, deviceToken: key },
      device: null,
    });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body.localRegister).toBe(true);
    // El acceso por PIN ya no recorre todos los equipos de todos los locales.
    expect(login.reads.names).not.toContain('devices:all');
    const session = login.body.session.access_token;
    const polled = await poll(cashier, { device: register, key, bearer: session });
    expect(polled.status, JSON.stringify(polled.body)).toBe(200);
    expect(polled.body.unchanged).toBe(true);
    expect(polled.body.actor).toMatchObject({ registerAuthorizedBy: admin.id, primary: true });
    expect(polled.reads.names).toContain('dexter_branch_security:register_verify');
    // Otra sesión del mismo cajero no sirve en la Caja del local.
    const other = await poll(cashier, { device: register, key });
    expect(other.body.code).toBe('REGISTER_SESSION_REVOKED');
    await db.db.query('update public.devices set active=false where id=$1', [register]);
    expect((await poll(cashier, { device: register, key, bearer: session })).body.code).toBe(
      'DEVICE_REVOKED',
    );
  });
});

describe('fotos y costo de mermas', () => {
  it('las rutas de fotos leen solo la foto pedida y conservan sus permisos', async () => {
    const heavy = ['dexter_branch_read_state', 'dexter_branch_security:media_list'];
    const photo = crypto.randomUUID();
    await call(cashier, 'commands', {
      body: {
        commands: [
          cmd(
            'register_attachment',
            { id: photo, name: 'nueva.jpg', mime: 'image/jpeg', size: 1000 },
            cashier,
            { branchId: branch },
          ),
        ],
      },
    });
    const upload = await call(cashier, 'attachments/upload', { body: { id: photo } });
    expect(upload.status, JSON.stringify(upload.body)).toBe(200);
    expect(upload.body.path).toMatch(new RegExp(`^staging/${cashier.id}/${photo}/[a-f0-9]{32}\\.jpg$`));
    expect(upload.reads.names.filter((name) => heavy.includes(name))).toEqual([]);
    expect(upload.reads.names.filter((name) => name === 'dexter_branch_attachment')).toHaveLength(1);
    expect(upload.reads.bytes).toBeLessThan(2000);
    // Apoyo no puede subir la foto de otro; nadie puede pedir una foto inexistente o mal escrita.
    expect((await call(support, 'attachments/upload', { body: { id: photo } })).body.code).toBe('FORBIDDEN');
    for (const id of [crypto.randomUUID(), 'no-es-una-foto', photo.toUpperCase()])
      expect((await call(admin, 'attachments/upload', { body: { id } })).body.code).toBe('FORBIDDEN');
    // Aún no está subida: nadie la puede ver.
    expect((await call(admin, `attachments/read?id=${photo}`)).body.code).toBe('FORBIDDEN');
    await db.security('media_set', {
      id: photo,
      path: `${cashier.id}/${photo}.jpg`,
      size: 1000,
      mime: 'image/jpeg',
      sha256: 'e'.repeat(64),
    });
    expect((await call(cashier, 'attachments/upload', { body: { id: photo } })).body).toEqual({
      completed: true,
    });
    expect((await call(cashier, 'attachments/complete', { body: { id: photo, path: 'x' } })).body).toEqual({
      ok: true,
    });
    const own = await call(cashier, `attachments/read?id=${photo}`);
    expect(own.status).toBe(200);
    expect(own.reads.names.filter((name) => heavy.includes(name))).toEqual([]);
    expect((await call(admin, `attachments/read?id=${photo}`)).status).toBe(200);
    // Apoyo la ve solo cuando es la imagen de un sabor.
    expect((await call(support, `attachments/read?id=${photo}`)).body.code).toBe('FORBIDDEN');
    await db.db.query(
      `update public.flavors set data=jsonb_set(data,'{imageId}',to_jsonb($2::text)) where id=$1`,
      [ids.plain, photo],
    );
    try {
      expect((await call(support, `attachments/read?id=${photo}`)).status).toBe(200);
    } finally {
      await db.db.query(`update public.flavors set data=data-'imageId' where id=$1`, [ids.plain]);
    }
  });

  it('el costo de una merma no consulta el estado de las fotos', async () => {
    await db.db.query(
      'update private.branch_members set permissions=permissions||\'{"inventory":true}\' where user_id=$1 and branch_id=$2',
      [cashier.id, branch],
    );
    const sizeId = (await db.forBranch(branch).load()).state.sizes[0].id;
    const body = { kind: 'served', candyMode: 'closed', sizeId, flavorIds: [ids.flavor], quantity: 1 };
    // Caja no recibe costos, ni siquiera con permiso de inventario y turno abierto.
    const refused = await call(cashier, 'loss-preview', { body });
    expect(refused.status).toBe(403);
    expect(refused.body).not.toHaveProperty('estimatedCost');
    const preview = await call(admin, 'loss-preview', { body });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({
      estimatedCost: expect.any(Number),
      photoRequired: expect.any(Boolean),
    });
    expect(preview.reads.names).not.toContain('dexter_branch_security:media_list');
    expect(preview.reads.names).not.toContain('dexter_branch_security:notification_status');
  });
});

describe('funciones nuevas de la base', () => {
  it('dexter_branch_profile devuelve el mismo elemento que dexter_branch_profiles', async () => {
    await db.db.query(
      `update private.branch_members set permissions='{"orders":false}' where user_id=$1 and branch_id=$2`,
      [support.id, branch],
    );
    await db.db.query('update public.profiles set active=false where id=$1', [ids.third]);
    const list = (
      await db.db.query<{ value: { id: string }[] }>('select public.dexter_branch_profiles($1) as value', [
        branch,
      ])
    ).rows[0].value;
    const people = (await db.db.query<{ id: string }>('select id from public.profiles')).rows.map(
      (r) => r.id,
    );
    expect(people).toContain(owner.id);
    for (const person of [...people, crypto.randomUUID()]) {
      const one = (
        await db.db.query<{ value: unknown }>('select public.dexter_branch_profile($1,$2) as value', [
          branch,
          person,
        ])
      ).rows[0].value;
      expect(one).toEqual(list.find((item) => item.id === person) ?? null);
    }
    await db.db.query('update public.profiles set active=true where id=$1', [ids.third]);
  });

  it('dexter_branch_attachment devuelve cada foto igual que el estado completo', async () => {
    const { state } = await db.forBranch(branch).load();
    expect(state.attachments.some((a) => a.status === 'uploaded')).toBe(true);
    for (const attachment of state.attachments)
      expect(await client.backend().forBranch(branch).attachment(attachment.id)).toEqual({
        attachment,
        flavorImage: state.flavors.some((f) => f.imageId === attachment.id),
      });
    const other = (await db.platform(admin.id, 'access')).branches.find(
      (b: { id: string }) => b.id !== branch,
    );
    expect(other).toBeDefined();
    expect(await client.backend().forBranch(other.id).attachment(state.attachments[0].id)).toEqual({
      flavorImage: false,
    });
  });

  it('dexter_branch_media devuelve los mismos elementos que media_list, solo de las fotos pedidas', async () => {
    const all = (await db.forBranch(branch).security('media_list')) as { id: string }[];
    expect(all.length).toBeGreaterThan(0);
    const wanted = [all[0].id, crypto.randomUUID()];
    const some = (
      await db.db.query<{ value: unknown }>('select public.dexter_branch_media($1,$2) as value', [
        branch,
        wanted,
      ])
    ).rows[0].value;
    expect(some).toEqual([all[0]]);
    const elsewhere = (
      await db.db.query<{ value: unknown }>('select public.dexter_branch_media($1,$2) as value', [
        crypto.randomUUID(),
        wanted,
      ])
    ).rows[0].value;
    expect(elsewhere).toEqual([]);
  });
});

it('sin las funciones nuevas el gateway vuelve a las lecturas anteriores', async () => {
  const legacy = await PgBackend.create();
  try {
    await legacy.db.exec(
      `drop function public.dexter_branch_profile(uuid,uuid); drop function public.dexter_branch_media(uuid,uuid[]);
       drop function public.dexter_branch_attachment(uuid,uuid);`,
    );
    const fallback = new PgliteSupabase(legacy.db);
    const legacyBranch = (await legacy.platform(admin.id, 'access')).legacyBranchId;
    const legacyGateway = createGateway({
      backend: fallback.backend(),
      allowedOrigins: [],
      now: () => new Date(NOW),
    });
    const response = await legacyGateway(
      new Request('http://localhost/dexter/snapshot', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fallback.token(cashier.id),
          'x-branch-id': legacyBranch,
          'x-device-id': cashier.deviceId,
          'x-device-token': 'test-device-token',
        },
        body: '{}',
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).actor.id).toBe(cashier.id);
    expect(fallback.reads().names).toContain('dexter_branch_profiles');
    await legacy.security('media_set', {
      id: ids.photo,
      path: `${cashier.id}/${ids.photo}.jpg`,
      size: 100,
      mime: 'image/jpeg',
      sha256: 'a'.repeat(64),
    });
    const photo = { id: ids.photo };
    const read = await legacyGateway(
      new Request('http://localhost/dexter/attachments/read?id=' + photo.id, {
        headers: {
          authorization: 'Bearer ' + fallback.token(admin.id),
          'x-branch-id': legacyBranch,
          'x-device-id': admin.deviceId,
          'x-device-token': 'test-device-token',
        },
      }),
    );
    expect(read.status).toBe(200);
    expect(fallback.reads().names).toContain('dexter_branch_read_state');
  } finally {
    await legacy.db.close();
  }
}, 60000);
