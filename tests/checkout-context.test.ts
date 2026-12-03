import { expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import {
  counterChanges,
  counterNeedsFullState,
  counterScope,
  counterState,
} from '../src/server/counter-state.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, support } from './support/fixture.ts';

it('el cobro v4 produce el mismo recibo y todas las mismas escrituras con el contexto de caja', async () => {
  const root = await PgBackend.create();
  try {
    const branch = (await root.platform(admin.id, 'access')).legacyBranchId;
    const store = root.forBranch(branch);
    const insert = async (table: string, data: Record<string, unknown>) => {
      const id = crypto.randomUUID();
      await root.db.query(`insert into public.${table}(id,branch_id,data) values($1,$2,$3)`, [
        id,
        branch,
        { ...data, id },
      ]);
      return id;
    };
    const size = (await store.load()).state.sizes[0];
    const candy = 'supply:minichicles';
    await root.db.query('update public.settings set data=data || $1::jsonb where branch_id=$2', [
      {
        v4Enabled: true,
        cashLimit: 1,
        v4: { recipes: { [size.id]: { [candy]: 2 } } },
        v5: { activatedAt: '2026-01-01T00:00:00Z', liquidAlertToleranceOunces: 1 },
      },
      branch,
    ]);
    await insert('shipments', {
      at: NOW,
      items: [{ article: 'sealed_bag:' + ids.flavor, unitCost: 5000, quantity: 1 }],
    });
    await insert('bags', { flavorId: ids.flavor, openedAt: NOW, candyLot: { candyId: candy, unitCost: 21 } });
    await insert('stock', {
      article: 'liquid:' + ids.flavor,
      quantity: -42,
      eventId: crypto.randomUUID(),
      at: NOW,
    });
    const target = await insert('requests', {
      type: 'difference',
      status: 'approved',
      at: NOW,
      by: admin.id,
    });
    const notice = await insert('notifications', {
      referenceId: target,
      channel: 'mermas',
      status: 'pending',
      attempts: 0,
      at: NOW,
    });
    await root.db.query("insert into private.notification_dispatch(id,status,attempts) values($1,'sent',2)", [
      notice,
    ]);
    const create = cmd(
      'create_order',
      { lines: [{ flavorId: ids.flavor, sizeId: size.id, quantity: 2 }] },
      cashier,
      { branchId: branch },
    );
    const original = await store.load();
    const opened = applyCommand(original.state, create, cashier, NOW);
    const orderId = opened.result.referenceId!;
    // Seed just the open order, so the following payment must resolve the pre-existing notice and alert.
    await root.db.query('insert into public.orders(id,branch_id,data) values($1,$2,$3)', [
      orderId,
      branch,
      opened.state.orders.find((o) => o.id === orderId),
    ]);
    const couponCode = 'ABCDEFGHJKLMNPQ2';
    const promotionId = await insert('promotions', {
      name: 'Cortesía sintética',
      delivery: 'coupon',
      effect: 'free',
      sizeIds: [size.id],
      flavorIds: [ids.flavor],
      alcohol: 'all',
      startsAt: '2026-01-01T00:00:00Z',
      endsAt: '2027-01-01T00:00:00Z',
      days: [],
      startTime: '00:00',
      endTime: '23:59',
      maxRedemptions: null,
      redemptions: 0,
      active: true,
      version: 1,
      by: admin.id,
      at: NOW,
      checkoutText: 'Verificar cupón',
    });
    await insert('coupons', {
      code: couponCode,
      promotionId,
      issuedBy: admin.id,
      issuedAt: NOW,
      expiresAt: '2027-01-01T00:00:00Z',
      status: 'issued',
      courtesy: true,
    });
    const full = (await store.load()).state;
    const dispatch = await store.security('notification_status');
    full.notifications = full.notifications.map((n) => ({
      ...n,
      ...dispatch.find((d: { id: string }) => d.id === n.id),
    }));

    for (const fields of [
      { method: 'cash', deliver: true },
      { method: 'transfer', accountId: ids.location, deliver: false },
      { method: 'cash', offline: true },
      { method: 'cash', codes: [couponCode.toLowerCase()], verifiedCodes: [couponCode], deliver: true },
    ]) {
      const pay = cmd(fields.codes ? 'redeem_coupon' : 'pay', { orderId, ...fields }, cashier, {
        branchId: branch,
      });
      const scope = counterScope(pay)!;
      const selected = await store.loadCounter(scope);
      expect(selected.checkoutContext).toBe(true);
      expect(counterNeedsFullState(selected, scope)).toBe(false);
      const partial = counterState(selected.state);
      const actor = { ...cashier, online: !fields.offline };
      const applied = applyCommand(partial, pay, actor, NOW);
      const reference = applyCommand(full, pay, actor, NOW);
      expect(applied.result).toEqual(reference.result);
      if (fields.codes) expect(applied.state.coupons[0].status).toBe('redeemed');
      expect(counterChanges(partial, applied.state)).toEqual(counterChanges(full, reference.state));
      expect(applied.state.orders[0].componentCosts?.[candy]).toBe(21);
      expect(applied.state.notifications.find((n) => n.id === notice)?.resolved).toBeDefined();
      expect(applied.state.requests.some((r) => r.liquidAlert?.kind === 'unregistered_bag')).toBe(true);
      expect(() =>
        applyCommand(partial, { ...pay, actorId: support.id, deviceId: support.deviceId }, support, NOW),
      ).toThrow();
    }
    const scope = counterScope(cmd('pay', { orderId }))!;
    for (const edit of [
      { paymentCredit: 0 },
      { carriedCouponFromId: crypto.randomUUID() },
      { status: 'paid' },
    ]) {
      await root.db.query('update public.orders set data=$1::jsonb || $2::jsonb where id=$3', [
        full.orders[0],
        edit,
        orderId,
      ]);
      expect(counterNeedsFullState(await store.loadCounter(scope), scope)).toBe(true);
    }
    await root.db.query('update public.orders set data=$1 where id=$2', [full.orders[0], orderId]);
    for (const config of [
      { scheduledCatalog: [{ effectiveAt: NOW }] },
      { unexplainedThresholds: { [ids.flavor]: 42 } },
    ]) {
      await root.db.query("update public.settings set data=jsonb_set(data,'{v5}',$1) where branch_id=$2", [
        config,
        branch,
      ]);
      expect(counterNeedsFullState(await store.loadCounter(scope), scope)).toBe(true);
    }
  } finally {
    await root.db.close();
  }
});
