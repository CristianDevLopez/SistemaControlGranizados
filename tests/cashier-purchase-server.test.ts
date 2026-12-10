import { expect, it } from 'vitest';
import { stockBalances } from '../src/domain/engine.ts';
import { createGateway } from '../src/server/gateway.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW } from './support/fixture.ts';

it('A-41 persiste una compra válida de caja una sola vez y rechaza las variantes inválidas', async () => {
  const backend = await PgBackend.create();
  try {
    const { legacyBranchId: branchId } = await backend.platform(admin.id, 'access');
    const store = backend.forBranch(branchId);
    const baseline = (await store.load()).state;
    const settings = { ...baseline.settings[0], v4Enabled: true, expenseLimit: 40000 };
    await backend.db.query('update public.settings set data=$1 where branch_id=$2', [settings, branchId]);
    const gateway = createGateway({ backend, allowedOrigins: [], now: () => new Date(NOW) });
    const pack = 'package:' + baseline.sizes[0].id;
    const purchase = {
      from: 'Tarazá',
      alreadyHere: true,
      paidWith: 'cash',
      supplier: 'Tienda de prueba',
      notes: 'Compra local de prueba',
      items: [{ article: pack, quantity: 2, unitCost: 20000 }],
    };
    const command = (payload: Record<string, unknown>) =>
      cmd('create_shipment', payload, cashier, { branchId, configVersion: settings.version });
    const send = async (purchaseCommand: ReturnType<typeof command>) => {
      const response = await gateway(
        new Request('http://localhost/dexter/commands', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + cashier.id,
            'x-device-id': cashier.deviceId,
            'x-device-token': 'test-device-token',
            'x-branch-id': branchId,
          },
          body: JSON.stringify({ commands: [purchaseCommand] }),
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()).results[0];
    };
    for (const invalid of [
      { ...purchase, from: 'Medellín' },
      { ...purchase, paidWith: 'treasury', locationId: ids.location },
      { ...purchase, items: [{ article: pack, quantity: 2, unitCost: 20001 }] },
      { ...purchase, items: [{ article: 'cup:' + baseline.sizes[0].id, quantity: 2, unitCost: 20000 }] },
    ]) {
      expect((await send(command(invalid))).status).toBe('conflict');
    }
    const rejected = (await store.load()).state;
    for (const key of ['shipments', 'stock', 'expenses', 'receipts'] as const)
      expect(rejected[key]).toEqual(baseline[key]);

    const valid = command(purchase);
    const result = await send(valid);
    expect(result.status, result.message).toBe('accepted');
    expect(await send(valid)).toEqual(result);
    const received = (await store.load()).state;
    const shipment = received.shipments.find((item) => item.id === result.referenceId);
    expect(shipment).toMatchObject({ status: 'received', from: 'Tarazá' });
    expect(received.expenses.filter((item) => item.shipmentId === shipment?.id)).toMatchObject([
      { amount: 40000, source: 'cash', shiftId: ids.shift },
    ]);
    expect(stockBalances(received)[pack]).toBe((stockBalances(rejected)[pack] ?? 0) + 2);
  } finally {
    await backend.db.close();
  }
}, 60000);
