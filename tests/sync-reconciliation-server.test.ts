import { expect, it } from 'vitest';
import { createGateway } from '../src/server/gateway.ts';
import { orderSyncIntent } from '../src/domain/sync-reconciliation.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, support } from './support/fixture.ts';
import type { Actor, Command } from '../src/domain/types.ts';

it('la API concilia el cobro atrasado y la cadena de ediciones, también desde una cola antigua', async () => {
  const backend = await PgBackend.create();
  try {
    const gateway = createGateway({ backend, allowedOrigins: [], now: () => new Date(NOW) });
    const post = async (route: string, body: unknown, actor: Actor = cashier) => {
      const response = await gateway(
        new Request('http://localhost/dexter/' + route, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + actor.id,
            'x-device-id': actor.deviceId,
            'x-device-token': 'test-device-token',
          },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const send = async (command: Command, actor = cashier) =>
      (await post('commands', { commands: [command] }, actor)).results[0];
    const initial = (await backend.load()).state;
    const created = await send(
      cmd('create_order', { lines: [{ flavorId: ids.flavor, sizeId: initial.sizes[0].id, quantity: 1 }] }),
    );
    const order = (await backend.load()).state.orders.find((o) => o.id === created.referenceId)!;
    const payment = cmd('pay', {
      orderId: order.id,
      expectedVersion: 1,
      expectedTotal: order.total,
      deliver: true,
      method: 'cash',
    });
    payment.payload.syncIntent = orderSyncIntent(order, payment);
    expect((await send(payment)).status).toBe('accepted');
    const before = (await backend.load()).state;
    const goods = () => ({
      orders: before.orders,
      payments: before.payments,
      deliveries: before.deliveries,
      stock: before.stock,
    });
    expect(await send({ ...payment, id: crypto.randomUUID() })).toMatchObject({
      status: 'accepted',
      code: 'SYNC_MATCHED',
    });
    const stale = cmd(
      'update_order',
      {
        orderId: order.id,
        expectedVersion: 1,
        offline: true,
        lines: order.lines.map((line) => ({ ...line, quantity: 2 })),
      },
      cashier,
      { sequence: 2425 },
    );
    expect(await send(stale)).toMatchObject({ code: 'ORDER_VERSION_CONFLICT', syncReview: true });
    const final = cmd(
      'update_order',
      {
        orderId: order.id,
        expectedVersion: 5,
        offline: true,
        syncAfterConflict: stale.id,
        lines: order.lines,
      },
      cashier,
      { sequence: 2428 },
    );
    expect(await send(final)).toMatchObject({ status: 'accepted', code: 'SYNC_MATCHED' });
    const archived = cmd('update_order', { orderId: order.id, expectedVersion: 2, lines: order.lines });
    await backend.security('sync_conflict', { command: archived, message: 'Conflicto antiguo' });
    await post('sync-check', { requestIds: [archived.id] }, support);
    expect((await backend.load()).state.requests.find((r) => r.id === archived.id)?.status).toBe('pending');
    await post('sync-check', { requestIds: [archived.id] });
    await post('sync-check', { requestIds: [archived.id] });
    const after = (await backend.load()).state;
    expect(
      after.requests
        .filter((r) => [stale.id, archived.id].includes(r.id))
        .every(
          (r) => r.status === 'approved' && r.resolutionAction === 'matched' && r.resolutionId === order.id,
        ),
    ).toBe(true);
    expect({
      orders: after.orders,
      payments: after.payments,
      deliveries: after.deliveries,
      stock: after.stock,
    }).toEqual(goods());
    expect(after.payments).toHaveLength(1);
    // An old web client cannot close an unrelated conflict by selecting any existing order.
    await backend.security('sync_conflict', { command: stale, message: 'Diferencia real' });
    const unrelated = await send(
      cmd('create_order', { lines: [{ flavorId: ids.flavor, sizeId: initial.sizes[0].id, quantity: 1 }] }),
    );
    const result = await send(
      cmd(
        'resolve_request',
        {
          requestId: stale.id,
          approve: true,
          resolutionId: unrelated.referenceId,
          resolutionNotes: 'Intento desde web anterior',
        },
        admin,
      ),
      admin,
    );
    expect(result.status).toBe('conflict');
  } finally {
    await backend.db.close();
  }
}, 60000);
