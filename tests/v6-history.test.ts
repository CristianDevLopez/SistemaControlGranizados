import { expect, it } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, ids, NOW } from './support/fixture.ts';
import { PgBackend } from './support/backend.ts';

it('protege el historial, pagina por revisiones y no repite filas del mismo ciclo', async () => {
  const db = await PgBackend.create();
  try {
    const branch = (await db.platform(admin.id, 'access')).legacyBranchId;
    const gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
    const request = (path: string, actor: typeof admin) =>
      gateway(
        new Request('http://localhost/dexter/' + path, {
          headers: {
            authorization: 'Bearer ' + actor.id,
            'x-branch-id': branch,
            'x-device-id': actor.deviceId,
            'x-device-token': 'test-device-token',
          },
        }),
      );
    expect((await request('history', cashier)).status).toBe(403);
    for (const [revision, count] of [
      [7, 3],
      [6, 1],
    ] as const)
      for (let index = 0; index < count; index++) {
        const id = crypto.randomUUID();
        await db.db.query('insert into public.audit(id,branch_id,data,revision) values($1,$2,$3,$4)', [
          id,
          branch,
          {
            id,
            eventId: id,
            by: admin.id,
            deviceId: admin.deviceId,
            at: NOW,
            receivedAt: NOW,
            action: 'history_test',
            detail: `${revision}:${index}`,
          },
          revision,
        ]);
      }
    const parameterId = crypto.randomUUID();
    await db.db.query('insert into public.parameters(id,branch_id,data,revision) values($1,$2,$3,$4)', [
      parameterId,
      branch,
      { id: parameterId, by: admin.id, at: NOW, kind: 'history_test', version: 1, before: null, after: {} },
      7,
    ]);
    const first = await (await request('history?limit=1', admin)).json();
    expect(first.audit).toHaveLength(3);
    expect(first.parameters).toHaveLength(1);
    expect(first.nextBefore).toBe(7);
    const second = await (await request('history?limit=1&before=' + first.nextBefore, admin)).json();
    expect(second.audit).toHaveLength(1);
    expect(new Set([...first.audit, ...second.audit].map((item) => item.id)).size).toBe(4);
    let cursor = second.nextBefore;
    let pages = 0;
    while (cursor !== undefined && pages < 10) {
      cursor = (await (await request('history?limit=1&before=' + cursor, admin)).json()).nextBefore;
      pages++;
    }
    expect(cursor).toBeUndefined();
  } finally {
    await db.db.close();
  }
}, 60000);
