import { applyCommand } from '../src/domain/engine.ts';
import { beforeAll, afterAll, test, expect } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, support, other, ids, NOW, cmd } from './support/fixture.ts';
let db: PgBackend, api: ReturnType<typeof createGateway>, branchId: string;
beforeAll(async () => {
  db = await PgBackend.create();
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
  api = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
}, 60000);
afterAll(async () => await db?.db.close());
test('la cotización de pérdida es solo para un admin: caja no recibe ningún costo', async () => {
  for (const actor of [cashier, admin, support]) {
    const response = await api(
      new Request('http://localhost/dexter/loss-preview', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + actor.id,
          'x-device-id': actor.deviceId,
          'x-device-token': 'test-device-token',
          'x-branch-id': branchId,
        },
        body: JSON.stringify({
          kind: 'served',
          flavorIds: [ids.flavor],
          sizeId: '00000000-0000-4000-8000-000000000016',
          quantity: 1,
        }),
      }),
    );
    expect(response.status).toBe(actor.role === 'admin' ? 200 : 403);
    const result = await response.json();
    expect(result).not.toHaveProperty('components');
    expect(result).not.toHaveProperty('unitCosts');
    expect(result).not.toHaveProperty('stock');
    if (actor.role === 'admin') expect(result).toHaveProperty('estimatedCost');
    else expect(result).not.toHaveProperty('estimatedCost');
  }
});

test('un reporte estructurado usa una sola aprobación independiente en el commit real', async () => {
  const actorRequest = async (actor: typeof admin, type: string, payload: Record<string, unknown>) => {
    const loaded = await db.load();
    const command = {
      ...cmd(type as any, payload, actor, { configVersion: loaded.state.settings[0].version }),
      branchId,
    };
    const r = await api(
      new Request('http://localhost/dexter/commands', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + actor.id,
          'x-device-id': actor.deviceId,
          'x-device-token': 'test-device-token',
          'x-branch-id': branchId,
        },
        body: JSON.stringify({ commands: [command] }),
      }),
    );
    return (await r.json()).results[0];
  };
  const loss = {
    kind: 'cups',
    sizeId: '00000000-0000-4000-8000-000000000016',
    quantity: 1,
    reasonType: 'Derrame',
    from: new Date(Date.parse(NOW) - 600000).toISOString(),
    until: new Date(Date.parse(NOW) - 300000).toISOString(),
    notes: 'Pérdida de prueba',
    evidenceId: ids.photo,
  };
  const report = await actorRequest(admin, 'report_damage', { loss });
  expect(report.status).toBe('accepted');
  expect(
    (await actorRequest(admin, 'resolve_request', { requestId: report.referenceId, approve: true })).status,
  ).toBe('conflict');
  const approved = await actorRequest(other, 'resolve_request', {
    requestId: report.referenceId,
    approve: true,
  });
  expect(approved.status, JSON.stringify(approved)).toBe('accepted');
  expect(approved.approvalPending).not.toBe(true);
  const state = (await db.load()).state;
  expect(
    state.stock.filter((m) => m.referenceId === report.referenceId && m.reason === 'reported_loss'),
  ).toHaveLength(1);
});

test('PostgreSQL rechaza componentes alterados y permite reintentar el mismo comando válido sin duplicación', async () => {
  const loss = {
    kind: 'cups',
    sizeId: '00000000-0000-4000-8000-000000000016',
    quantity: 1,
    reasonType: 'Derrame',
    from: new Date(Date.parse(NOW) - 600000).toISOString(),
    until: new Date(Date.parse(NOW) - 300000).toISOString(),
    notes: 'Pérdida con componentes verificados',
    evidenceId: ids.photo,
  };
  let loaded = await db.load();
  const reportCommand = cmd('report_damage', { loss }, admin, {
    branchId,
    configVersion: loaded.state.settings[0].version,
  });
  const report = applyCommand(loaded.state, reportCommand, admin, NOW);
  await db.commit(loaded.revision, reportCommand, report.state, report.result);
  loaded = await db.load();
  const command = cmd('resolve_request', { requestId: report.result.referenceId, approve: true }, other, {
    branchId,
    configVersion: loaded.state.settings[0].version,
  });
  const approved = applyCommand(loaded.state, command, other, NOW),
    forged = structuredClone(approved.state);
  const move = forged.stock.find((m) => m.eventId === command.id)!;
  move.quantity -= 1;
  await expect(db.commit(loaded.revision, command, forged, approved.result)).rejects.toThrow(/componentes/);
  const afterFailure = await db.load();
  expect(afterFailure.state.requests.find((r) => r.id === report.result.referenceId)?.status).toBe('pending');
  await db.commit(loaded.revision, command, approved.state, approved.result);
  await db.commit(loaded.revision, command, approved.state, approved.result);
  expect((await db.load()).state.stock.filter((m) => m.eventId === command.id)).toHaveLength(1);
});

test('PostgreSQL permite al cajero activar solo la programación aprobada y rechaza alterar su selección', async () => {
  let loaded = await db.load();
  const scheduleCommand = cmd(
    'start_audit',
    { scheduledAt: new Date(Date.parse(NOW) + 60000).toISOString() },
    admin,
    { branchId, configVersion: loaded.state.settings[0].version },
  );
  const scheduled = applyCommand(loaded.state, scheduleCommand, admin, NOW);
  await db.commit(loaded.revision, scheduleCommand, scheduled.state, scheduled.result);
  loaded = await db.load();
  const at = new Date(Date.parse(NOW) + 120000).toISOString();
  const activation = cmd(
    'start_audit',
    { activateScheduled: true, scheduleId: scheduleCommand.id },
    cashier,
    { at, branchId, configVersion: loaded.state.settings[0].version },
  );
  const activated = applyCommand(loaded.state, activation, cashier, at);
  const forged = structuredClone(activated.state);
  forged.settings[0].auditRequest!.items = [];
  await expect(db.commit(loaded.revision, activation, forged, activated.result)).rejects.toThrow(
    /ADMIN_REQUIRED/,
  );
  await db.commit(loaded.revision, activation, activated.state, activated.result);
  await db.commit(loaded.revision, activation, activated.state, activated.result);
  const after = (await db.load()).state;
  expect(after.settings[0].scheduledSurpriseAudit).toBeUndefined();
  expect(after.settings[0].auditRequest?.by).toBe(admin.id);
  expect(after.settings[0].auditId).toBe(activated.state.settings[0].auditId);
  expect(after.stock).toEqual(loaded.state.stock);
});
