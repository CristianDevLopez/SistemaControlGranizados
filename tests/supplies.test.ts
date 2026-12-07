import { expect, it } from 'vitest';
import {
  applyCommand,
  shiftCountArticles,
  stockBalances,
  visibleClosingArticles,
  visibleClosingPreview,
} from '../src/domain/engine.ts';
import { supplyDuration } from '../src/domain/inventory.ts';
import { operationalAuditSelection } from '../src/domain/operational-audit.ts';
import { approvedSupplyCounts, supplyCoverage } from '../src/domain/supply-consumption.ts';
import { globalArticles, machines } from '../src/domain/v5-inventory.ts';
import { admin, cashier, cmd, fixture, ids, order, run } from './support/fixture.ts';

it('estima la duración en unidades cerradas y no descuenta los insumos al vender', () => {
  const article = 'supply:pitillo-cuchara';
  const monday = '2026-11-16T17:00:00.000Z';
  const thursday = '2026-11-19T17:00:00.000Z';
  let state = run(fixture(), 'save_supply', { article, unit: 'bolsa', initial: 5 }, admin).state;
  expect(() => run(state, 'save_supply', { article, unit: 'bolsa', initial: 6 }, admin)).toThrow(
    /ya se registró/,
  );
  const open = (at: string) =>
    applyCommand(state, cmd('open_supply', { article }, cashier, { at }), cashier, at).state;
  // Arrange the operating shift of this fixture before its first sale.
  state.shifts[0].openedAt = monday;
  state.shifts[0].requestedAt = monday;
  delete state.shifts[0].businessDate;
  delete state.shifts[0].operationalExpiresAt;
  delete state.shifts[0].operationalCutoffMinutes;
  state = open(monday);
  const pending: string[] = [];
  for (let index = 0; index < 3; index++) {
    const sale = order(state, 100);
    state = sale.state;
    pending.push(sale.order.id);
  }
  for (const orderId of pending) {
    const at = '2026-11-17T17:00:00.000Z';
    state = applyCommand(state, cmd('pay', { orderId }, cashier, { at }), cashier, at).state;
  }
  expect(stockBalances(state)[article]).toBe(4);
  state = open(thursday);
  expect(supplyDuration(state).find((item) => item.id === article)).toMatchObject({
    remaining: 3,
    days: 3,
    cups: 300,
  });
  expect(visibleClosingArticles(state, state.shifts[0]).some((item) => item.id === article)).toBe(false);
  expect(state.audit.find((item) => item.action === 'save_supply')?.detail).toContain('Saldo inicial: 5');
});

it('reserva los insumos para un arqueo global o personalizado', () => {
  let state = fixture();
  const supply = 'supply:bolsa-cierre';
  const flavor = state.flavors[0].id;
  const bag = `sealed_bag:${flavor}`;
  const select = (items: string[]) =>
    run(state, 'review_shift', { shiftId: ids.shift, action: 'set_closing_supplies', items }, admin);

  expect(() => select([`liquid:${flavor}`])).toThrow(/insumos del inventario/);
  expect(() => select(['supply:desconocido'])).toThrow(/insumos del inventario/);
  expect(() => select([supply])).toThrow(/insumos del inventario/);
  state = select([bag, bag]).state;
  expect(state.shifts[0].closingSupplies).toEqual([bag]);
  state.shifts[0].blindOpening = { depth: 'deep', status: 'pending' };
  state.shifts[0].closingCountMode = 'full';
  expect(shiftCountArticles(state, state.shifts[0], 'opening').map((item) => item.id)).not.toContain(supply);
  expect(shiftCountArticles(state, state.shifts[0], 'closing').map((item) => item.id)).not.toContain(supply);
  expect(operationalAuditSelection(state, 'default', true, []).items).not.toContain(supply);
  expect(operationalAuditSelection(state, 'custom', false, [supply]).items).toContain(supply);
  expect(operationalAuditSelection(state, 'global', true, []).items).toContain(supply);

  const preview = visibleClosingPreview(state, state.shifts[0]);
  expect(preview.expectedItems).not.toHaveProperty(supply);
  expect(preview.expectedItems[bag]).toBe(stockBalances(state)[bag] ?? 0);
  expect(preview.expectedItems).not.toHaveProperty('coronita');
});

it('registra consumo entre arqueos y muestra un sobrante sin pedir reconteo', () => {
  const supply = 'supply:bolsa-t25';
  let state = fixture();
  state.settings[0].v4Enabled = true;
  state = run(state, 'save_supply', { article: supply, unit: 'paquete', initial: 4 }, admin).state;
  const count = (at: string, amount: number) => {
    state.shifts[0].v5GlobalStatus ??= 'counting';
    const fields = globalArticles(state).filter((item) => !item.id.startsWith('liquid:'));
    state = applyCommand(
      state,
      cmd(
        'v4',
        {
          action: 'global_count',
          shiftId: ids.shift,
          cash: 20000,
          items: Object.fromEntries(fields.map((item) => [item.id, item.id === supply ? amount : 0])),
          machineLevels: Object.fromEntries(machines(state).map((machine) => [machine.id, 0])),
        },
        cashier,
        { at },
      ),
      cashier,
      at,
    ).state;
    const requestId = state.shifts[0].v5GlobalRequestId;
    expect(requestId).toBeTruthy();
    state = applyCommand(
      state,
      cmd(
        'v4',
        {
          action: 'global_review',
          requestId,
          approve: true,
          notes: 'Arqueo verificado',
        },
        admin,
        { at },
      ),
      admin,
      at,
    ).state;
  };
  const start = '2026-12-01T16:00:00.000Z';
  const end = '2026-12-08T16:00:00.000Z';
  count(start, 4);
  count(end, 1);
  expect(state.counts.at(-1)?.supplyObservations?.[supply]).toEqual({
    kind: 'consumption',
    quantity: 3,
    from: start,
    to: end,
  });
  expect(state.counts.at(-1)?.differences?.[supply]).toBe(0);
  expect(stockBalances(state)[supply]).toBe(1);
  expect(supplyCoverage(approvedSupplyCounts(state), supply, 1, end)?.weekly).toBe(3);
  expect(state.requests.some((request) => request.merma?.article === supply)).toBe(false);
  count('2026-12-15T16:00:00.000Z', 3);
  expect(state.counts.at(-1)?.supplyObservations?.[supply]).toMatchObject({ kind: 'surplus', quantity: 2 });
});
