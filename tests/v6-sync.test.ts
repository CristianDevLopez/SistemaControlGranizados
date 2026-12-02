import { expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { mergeSnapshot } from '../src/lib/incremental-sync.ts';
import { admin, cashier, ids, NOW } from './support/fixture.ts';
it('reconstruye cambios y eliminaciones de una revisión sin repetir el estado completo', async () => {
  const db = await PgBackend.create();
  try {
    const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
    const gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
    const get = async (path: string) => {
      const response = await gateway(
        new Request('http://localhost/dexter/' + path, {
          headers: {
            authorization: 'Bearer ' + admin.id,
            'x-branch-id': branch,
            'x-device-id': admin.deviceId,
            'x-device-token': 'test-device-token',
          },
        }),
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const base = await get('snapshot');
    await db.db.query('update private.branch_runtime set revision=revision+1 where branch_id=$1', [branch]);
    await db.db.query(
      "update public.flavors set data=jsonb_set(data,'{name}','\"Nombre actualizado\"'), revision=(select revision from private.branch_runtime where branch_id=$1) where id=$2",
      [branch, ids.flavor],
    );
    const delta = await get('sync?since=' + base.revision);
    expect(delta.delta).toBe(true);
    expect(delta.state).toBeUndefined();
    expect(delta.changes.flavors).toHaveLength(1);
    expect(mergeSnapshot(base, delta).state).toEqual((await get('snapshot')).state);
    const next = mergeSnapshot(base, delta);
    await db.db.query('delete from public.flavors where branch_id=$1 and id=$2', [branch, ids.plain]);
    const removed = await get('sync?since=' + next.revision);
    expect(mergeSnapshot(next, removed).state.flavors.some((f) => f.id === ids.plain)).toBe(false);
    expect((await get('sync?since=' + removed.revision)).unchanged).toBe(true);
  } finally {
    await db.db.close();
  }
}, 60000);

it('convierte cambios de metadatos privados en revisiones delta de sus filas públicas', async () => {
  const db = await PgBackend.create();
  try {
    const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
    const notificationId = crypto.randomUUID(),
      attachmentId = crypto.randomUUID();
    const before = (
      await db.db.query<{ revision: number }>(
        'select revision from private.branch_runtime where branch_id=$1',
        [branch],
      )
    ).rows[0].revision;
    await db.db.query('insert into public.notifications(id,branch_id,data) values($1,$2,$3::jsonb)', [
      notificationId,
      branch,
      JSON.stringify({ id: notificationId, at: NOW }),
    ]);
    await db.db.query('insert into private.notification_dispatch(id) values($1)', [notificationId]);
    const notification = (
      await db.db.query<{ revision: number }>('select revision from public.notifications where id=$1', [
        notificationId,
      ])
    ).rows[0].revision;
    expect(notification).toBeGreaterThan(before);
    await db.db.query('update private.notification_dispatch set status=$2 where id=$1', [
      notificationId,
      'sent',
    ]);
    const afterDispatch = (
      await db.db.query<{ revision: number }>('select revision from public.notifications where id=$1', [
        notificationId,
      ])
    ).rows[0].revision;
    expect(afterDispatch).toBeGreaterThan(notification);
    await db.db.query('delete from private.notification_dispatch where id=$1', [notificationId]);
    const afterDelete = (
      await db.db.query<{ revision: number }>('select revision from public.notifications where id=$1', [
        notificationId,
      ])
    ).rows[0].revision;
    expect(afterDelete).toBeGreaterThan(afterDispatch);
    await db.db.query('insert into public.attachments(id,branch_id,data) values($1,$2,$3::jsonb)', [
      attachmentId,
      branch,
      JSON.stringify({ id: attachmentId, status: 'pending' }),
    ]);
    await db.db.query(
      'insert into private.media_uploads(attachment_id,path,sha256,size,mime) values($1,$2,$3,$4,$5)',
      [attachmentId, 'p', 'h', 1, 'image/jpeg'],
    );
    const attachment = (
      await db.db.query<{ revision: number }>('select revision from public.attachments where id=$1', [
        attachmentId,
      ])
    ).rows[0].revision;
    expect(attachment).toBeGreaterThan(afterDispatch);
  } finally {
    await db.db.close();
  }
}, 60000);
