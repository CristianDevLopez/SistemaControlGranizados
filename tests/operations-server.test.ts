import { closingPreview } from '../src/domain/engine.ts';
import { shiftCountArticles } from '../src/domain/engine.ts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { admin, cashier, other, support, cmd, ids, NOW, countedItems } from './support/fixture.ts';
import type { Actor, CommandType } from '../src/domain/types.ts';
import { applyCommand } from '../src/domain/engine.ts';

let db: PgBackend, gateway: ReturnType<typeof createGateway>, branchId: string;
beforeAll(async () => {
  db = await PgBackend.create();
  gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
}, 60000);
afterAll(async () => {
  await db?.db.close();
});
async function request(route: string, body: unknown, actor: Actor = admin) {
  const response = await gateway(
    new Request(`http://localhost/dexter/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actor.id}`,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
        'x-branch-id': branchId,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}
async function execute(type: CommandType, payload: Record<string, unknown>, actor: Actor = admin) {
  const s = (await db.load()).state;
  const c = cmd(type, payload, actor, {
    branchId,
    configVersion: s.settings[0].version,
    shiftId:
      s.shifts.find((shift) => shift.status === 'open')?.id ??
      (type === 'request_shift' ? undefined : ids.shift),
  });
  return (await request('commands', { commands: [c] }, actor)).body.results[0];
}

async function approve(requestId: string) {
  const result = await execute('resolve_change', { requestId, approve: true }, other);
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  return result;
}

async function updatePermissions(userId: string, permissions: Record<string, boolean>) {
  const proposed = await request('users/update', { userId, permissions });
  expect(proposed.status).toBe(200);
  await approve(proposed.body.result.referenceId);
}

it('guarda permisos por local, los aplica en nuevas solicitudes y rechaza cambios de trabajadores', async () => {
  expect(
    (await request('users/update', { userId: support.id, permissions: { orders: false } }, cashier)).status,
  ).toBe(403);
  expect((await request('users/update', { userId: support.id, permissions: { unknown: true } })).status).toBe(
    400,
  );
  await updatePermissions(support.id, { orders: false });
  expect((await db.forBranch(branchId).profile(support.id))?.permissions).toEqual({ orders: false });
  expect((await db.profile(support.id))?.permissions).toEqual({});
  const snapshot = await request('snapshot', {}, support);
  expect(snapshot.body.actor.permissions).toEqual({ orders: false });
  const lines = [{ flavorId: ids.flavor, sizeId: snapshot.body.state.sizes[0].id, quantity: 1 }];
  const rejected = await execute('create_order', { lines }, support);
  expect(rejected).toMatchObject({ status: 'conflict', code: 'FORBIDDEN' });
  expect((await db.load()).state.orders).toHaveLength(0);
  await updatePermissions(support.id, { orders: true });
  const created = await execute('create_order', { lines }, support);
  expect(created.status).toBe('accepted');
  expect((await request('snapshot', {}, cashier)).body.state.orders[0]).toMatchObject({
    sellerId: support.id,
  });
  expect((await execute('pay', { orderId: created.referenceId }, support)).status).toBe('conflict');
  await updatePermissions(cashier.id, { payments: false });
  expect((await execute('pay', { orderId: created.referenceId }, cashier)).code).toBe('FORBIDDEN');
  // Simula un contexto que fue calculado antes de revocar el permiso.
  const loaded = await db.forBranch(branchId).load();
  const staleCommand = cmd('pay', { orderId: created.referenceId }, cashier, { branchId });
  const staleState = applyCommand(loaded.state, staleCommand, cashier, NOW);
  await expect(
    db.forBranch(branchId).commit(loaded.revision, staleCommand, staleState.state, staleState.result),
  ).rejects.toThrow(/PERMISSION_DENIED/);
  await updatePermissions(cashier.id, {});
  expect(
    (
      await execute(
        'pay',
        { orderId: created.referenceId, method: 'transfer', accountId: ids.location },
        cashier,
      )
    ).status,
  ).toBe('accepted');
});

it('verifica transferencias por separado y aplica cambios de medio sin editar el conteo', async () => {
  const state = (await db.load()).state;
  const sale = state.orders.find((order) => order.status === 'paid')!;
  const payment = state.payments.find((item) => item.orderId === sale.id)!;
  expect((await request('snapshot', {}, cashier)).body.state.transferSummary).toEqual([
    { name: state.locations[0].name, amount: 14000 },
  ]);
  const change = await execute(
    'request_payment_change',
    { orderId: sale.id, notes: 'Fue en efectivo.' },
    cashier,
  );
  expect(change.status).toBe('accepted');
  const close = await execute(
    'submit_blind_count',
    {
      kind: 'closing',
      shiftId: ids.shift,
      cash: 20000,
      attempt: 1,
      items: countedItems(state),
    },
    cashier,
  );
  expect(close.code).toBe('COUNT_MATCHED');
  const closed = (await db.load()).state;
  expect(closed.counts[0]).toMatchObject({ difference: 0 });
  expect(closed.counts[0]).not.toHaveProperty('expectedPayments');
  expect(
    (await execute('review_shift', { action: 'verify_transfer', shiftId: ids.shift, paymentId: payment.id }))
      .status,
  ).toBe('accepted');
  const correction = await execute('review_shift', {
    action: 'correct_payment',
    shiftId: ids.shift,
    requestId: change.referenceId,
    method: 'cash',
    notes: 'Revisado.',
  });
  expect(correction.status, JSON.stringify(correction)).toBe('accepted');
  const loaded = await db.forBranch(branchId).load();
  expect(loaded.state.counts).toEqual(closed.counts);
  expect(loaded.state.payments).toHaveLength(3);
  expect(loaded.state.shifts[0].closingReview?.status).toBe('pending');
  const expense = {
    shiftId: ids.shift,
    source: 'cash',
    amount: 1000,
    category: state.settings[0].expenseCategories[0],
    supplier: 'Proveedor',
    notes: 'Corrección',
  };
  const bypass = cmd('expense', expense, cashier, { branchId, shiftId: undefined });
  await expect(
    db
      .forBranch(branchId)
      .commit(loaded.revision, bypass, loaded.state, { id: bypass.id, status: 'accepted', message: '' }),
  ).rejects.toThrow(/SHIFT_CLOSED/);
  expect((await execute('expense', expense, cashier)).code).toBe('SHIFT_CLOSED');
  expect((await execute('expense', expense)).status).toBe('accepted');
  expect((await db.load()).state.expenses[0].shiftId).toBe(ids.shift);
});

it('confirma un canje parcial de tres códigos con la venta y preserva el no utilizado en PostgreSQL', async () => {
  const pending = (await db.load()).state.expenses.filter((item) => item.status === 'pending');
  for (const expense of pending)
    expect((await execute('approve_expense', { expenseId: expense.id, approve: true }, other)).status).toBe(
      'accepted',
    );
  const prior = (await db.load()).state;
  const original = prior.counts.find((item) => item.id === prior.shifts[0].closingCountId)!;
  const preview = closingPreview(prior, ids.shift, original);
  const approved = await execute('approve_closing', {
    shiftId: ids.shift,
    preview,
    verified: true,
    notes: 'Cierre revisado',
    cash: original.cash,
    retained: original.cash,
    items: original.items,
    payments: preview.expectedPayments,
  });
  expect(approved.status, approved.message).toBe('accepted');
  const opening = await execute('request_shift', {}, cashier);
  expect(opening.status, opening.message).toBe('accepted');
  const authorized = await execute('authorize_shift', { shiftId: opening.referenceId });
  expect(authorized.status, authorized.message).toBe('accepted');
  const state = (await db.load()).state;
  const shift = state.shifts.find((shift) => shift.id === opening.referenceId)!;
  const items = Object.fromEntries(shiftCountArticles(state, shift, 'opening').map(({ id }) => [id, 0]));
  const counted = await execute(
    'submit_blind_count',
    {
      kind: 'opening',
      shiftId: shift.id,
      cash: shift.base,
      items,
      attempt: 1,
    },
    cashier,
  );
  expect(counted.status, counted.message).toBe('accepted');
  const proposed = await execute('save_promotion', {
    name: 'Cortesía exacta',
    effect: 'free',
    delivery: 'coupon',
    sizeIds: [state.sizes[0].id],
    flavorIds: [ids.flavor],
    stackable: true,
    startsAt: '2026-01-01T00:00:00Z',
    endsAt: '2027-01-01T00:00:00Z',
  });
  expect(proposed.approvalPending).toBe(true);
  const promotion = await approve(proposed.referenceId);
  for (let i = 0; i < 3; i++)
    expect(
      (
        await execute('issue_coupon', {
          promotionId: promotion.referenceId,
          courtesy: true,
          expiresAt: '2026-12-01T00:00:00Z',
        })
      ).status,
    ).toBe('accepted');
  const coupons = (await db.load()).state.coupons;
  expect(coupons.every((c) => c.benefit?.sizeIds[0] === state.sizes[0].id)).toBe(true);
  const created = await execute(
    'create_order',
    {
      lines: [{ flavorId: ids.flavor, sizeId: state.sizes[0].id, quantity: 2 }],
    },
    cashier,
  );
  const data = { orderId: created.referenceId, codes: coupons.map((c) => c.code) };
  expect((await request('quote', data, support)).status).toBe(403);
  expect((await request('quote', data, admin)).status).toBe(403);
  expect((await execute('redeem_coupon', { ...data, offline: true }, cashier)).status).toBe('conflict');
  const quote = await request('quote', data, cashier);
  expect(quote.body).toMatchObject({ total: 0 });
  expect(quote.body.applications).toHaveLength(2);
  expect(quote.body.unusedCodes).toHaveLength(1);
  const result = await execute(
    'redeem_coupon',
    {
      orderId: created.referenceId,
      codes: coupons.map((c) => c.code),
      expectedTotal: 0,
    },
    cashier,
  );
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  const paid = (await db.load()).state;
  expect(paid.coupons.filter((c) => c.status === 'redeemed')).toHaveLength(2);
  expect(paid.coupons.find((c) => c.code === quote.body.unusedCodes[0])?.status).toBe('issued');
  expect(paid.payments.filter((p) => p.orderId === created.referenceId)).toEqual([]);
});

it('las nuevas funciones de perfiles siguen inaccesibles para roles del navegador', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.db.exec(`set role ${role}`);
    try {
      await expect(
        db.db.query('select public.dexter_branch_profile_save($1,$2)', [
          branchId,
          { id: support.id, role: 'admin', active: true, permissions: {} },
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.db.query('select permissions from private.branch_members')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await db.db.exec('reset role');
    }
  }
});
