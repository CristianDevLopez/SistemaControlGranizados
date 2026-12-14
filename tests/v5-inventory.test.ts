import { purchasePlan } from '../src/domain/purchase-plan.ts';
import { expect, it } from 'vitest';
import { stockBalances, applyCommand } from '../src/domain/engine.ts';
import { globalArticles, machines, presentations, packageArticle } from '../src/domain/v5-inventory.ts';
import { candies, candyRecipe } from '../src/domain/v4-catalog.ts';
import { inventoryForecast } from '../src/domain/candy-forecast.ts';
import {
  fixture,
  run,
  order,
  admin,
  other,
  cashier,
  ids,
  NOW,
  cmd,
  chooseReference,
} from './support/fixture.ts';
import type { State } from '../src/domain/types.ts';
function ready() {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  return s;
}
function submitGlobal(s: State, packages = 3) {
  const payload = {
    action: 'global_count',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(
      globalArticles(s)
        .filter((a) => !a.id.startsWith('liquid:'))
        .map((a) => [a.id, a.id.startsWith('candy_pack:') ? packages : 0]),
    ),
    machineLevels: Object.fromEntries(machines(s).map((m) => [m.id, 0.5])),
  };
  s = run(s, 'v4', payload, cashier).state;
  return run(s, 'v4', payload, cashier).state;
}
function activate(s = ready(), packages = 3) {
  s = submitGlobal(s, packages);
  const requestId = s.shifts[0].v5GlobalRequestId!;
  s = run(
    s,
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Conteo físico verificado' },
    admin,
  ).state;
  return chooseReference(s, s.requests.find((r) => r.id === requestId)!.referenceId!);
}
it('la referencia global conserva los dos originales y aplica el saldo una sola vez', () => {
  let s = submitGlobal(ready(), 5);
  const original = s.counts.map((c) => structuredClone(c.items));
  s.stock.push({
    id: crypto.randomUUID(),
    article: packageArticle('supply:cintas'),
    quantity: 1,
    reason: 'receipt',
    at: '2026-10-23T16:01:00Z',
    by: admin.id,
    referenceId: ids.shift,
    eventId: crypto.randomUUID(),
  });
  const requestId = s.shifts[0].v5GlobalRequestId!;
  s = run(s, 'v4', { action: 'global_review', requestId, approve: true, notes: 'Verificado' }, admin).state;
  s = chooseReference(s, s.requests.find((r) => r.id === requestId)!.referenceId!);
  expect(s.counts.slice(0, 2).map((c) => c.items)).toEqual(original);
  expect(stockBalances(s)[packageArticle('supply:cintas')]).toBe(6);
  expect(stockBalances(s)['supply:cintas']).toBe(0);
  expect(stockBalances(s)['liquid:' + ids.flavor]).toBeCloseTo(12 * 0.5 * 33.8140227, 2);
  expect(s.shifts[0].v5GlobalStatus).toBe('approved');
});
it('nadie aprueba su propio arqueo ni modifica uno ya aprobado', () => {
  let s = submitGlobal(ready());
  const p = {
    action: 'global_review',
    requestId: s.shifts[0].v5GlobalRequestId,
    approve: true,
    notes: 'Verificado',
  };
  expect(() => run(s, 'v4', p, { ...cashier, role: 'admin' })).toThrow(/Otro administrador/);
  s = run(s, 'v4', p, admin).state;
  expect(() => run(s, 'v4', p, other)).toThrow(/pendiente/);
});
it('abrir el siguiente paquete suma contenido sin inventar rendimiento ni merma', () => {
  let s = ready();
  s.settings[0].v5 = {
    presentations: [
      {
        id: 'cintas',
        candyId: 'supply:cintas',
        name: 'Cintas pequeñas',
        contents: 25,
        cost: 2500,
        active: true,
      },
    ],
  };
  s = activate(s, 2);
  s = run(s, 'v4', { action: 'open_candy', presentationId: 'cintas', shiftId: ids.shift }, cashier).state;
  const created = order(s, 20);
  s = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  expect(stockBalances(s)['supply:cintas']).toBe(5);
  s = run(s, 'v4', { action: 'open_candy', presentationId: 'cintas', shiftId: ids.shift }, cashier).state;
  expect(s.bags[0].candyLot).not.toHaveProperty('sold');
  expect(s.bags[0].candyLot).not.toHaveProperty('loss');
  expect(s.requests.find((r) => r.merma?.type === 'Dulces')).toBeUndefined();
  expect(stockBalances(s)['supply:cintas']).toBe(30);
  expect(stockBalances(s)[packageArticle('cintas')]).toBe(0);
});
it('minichicles se abren con 35,27 oz y conservan las dosis iniciales', () => {
  let s = activate();
  s = run(
    s,
    'v4',
    { action: 'open_candy', presentationId: 'supply:minichicles', shiftId: ids.shift },
    cashier,
  ).state;
  expect(stockBalances(s)['supply:minichicles']).toBeCloseTo(35.27);
  expect(candyRecipe(s, s.sizes[0].id)['supply:minichicles']).toBe(1);
  const twentyFour = s.sizes.find((size) => size.ounces === 24)!;
  expect(candyRecipe(s, twentyFour.id)['supply:minichicles']).toBe(2);
});
it('las recetas requieren otro administrador y las ventas anteriores conservan su receta', () => {
  let s = activate();
  const created = order(s);
  s = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  const oldRecipe = structuredClone(s.orders[0].lines[0].candyRecipe);
  const proposal = run(
    s,
    'v4',
    { action: 'recipe', sizeId: s.sizes[0].id, recipe: { 'supply:cintas': 3 } },
    admin,
  );
  expect(proposal.result.approvalPending).toBe(true);
  expect(() =>
    run(proposal.state, 'resolve_change', { requestId: proposal.result.referenceId, approve: true }, admin),
  ).toThrow();
  s = run(
    proposal.state,
    'resolve_change',
    { requestId: proposal.result.referenceId, approve: true },
    other,
  ).state;
  expect(candyRecipe(s, s.sizes[0].id)['supply:cintas']).toBe(3);
  expect(s.orders[0].lines[0].candyRecipe).toEqual(oldRecipe);
  expect(s.parameters.some((p) => p.kind === 'recipe')).toBe(true);
});
it('el artículo nuevo queda disponible para comprar y pendiente de activación de receta', () => {
  const created = run(
    ready(),
    'v4',
    { action: 'register_article', category: 'Dulces', name: 'Ultra', unit: 'g', contents: 1000, cost: 10000 },
    cashier,
  );
  const added = candies(created.state).find((c) => c.name === 'Ultra')!;
  expect(added.active).toBe(false);
  expect(presentations(created.state).some((p) => packageArticle(p.id) === created.result.referenceId)).toBe(
    true,
  );
  expect(candyRecipe(created.state, created.state.sizes[0].id)[added.id]).toBeUndefined();
});
it('la merma fija de líquido se aplica una sola vez al abrir una bolsa', () => {
  let s = activate();
  const before = stockBalances(s)['liquid:' + ids.flavor];
  s.stock.push({
    id: crypto.randomUUID(),
    article: 'sealed_bag:' + ids.flavor,
    quantity: 1,
    reason: 'receipt',
    at: NOW,
    by: admin.id,
    referenceId: ids.shift,
    eventId: crypto.randomUUID(),
  });
  const command = cmd('open_bag', { flavorId: ids.flavor }, cashier, {
    configVersion: s.settings[0].version,
  });
  const opened = applyCommand(s, command, cashier, NOW);
  expect(stockBalances(opened.state)['liquid:' + ids.flavor] - before).toBeCloseTo(
    s.settings[0].bagOunces - 2.9,
  );
  expect(applyCommand(opened.state, command, cashier, NOW).state.stock).toHaveLength(
    opened.state.stock.length,
  );
});
it('el pronóstico no recomienda cantidades antes de tener consumo medido', () => {
  const s = activate();
  expect(purchasePlan(s, NOW).rows.every((row) => row.demand === 0)).toBe(true);
});
it('el modelo activo bloquea el conteo antiguo de dulces y permite otro arqueo global del mismo turno', () => {
  let s = activate();
  expect(() =>
    run(s, 'v4', { action: 'candy_count', article: 'supply:cintas', bags: 1, fraction: 1 }, admin),
  ).toThrow(/paquetes cerrados/);
  const before = s.counts.map((c) => structuredClone(c));
  s = run(s, 'start_audit', { shiftId: ids.shift, mode: 'full', global: true }, admin).state;
  expect(s.shifts[0].v5GlobalCountIds).toEqual([]);
  expect(s.shifts[0].v5GlobalRequestId).toBeUndefined();
  expect(s.counts).toEqual(before);
});
it('el ajuste que establece la referencia no se convierte en consumo ni dispara compras', () => {
  const s = activate();
  s.stock.push({
    id: crypto.randomUUID(),
    article: 'supply:pitillo-cuchara',
    quantity: -100,
    reason: 'audit_adjustment',
    referenceId: s.settings[0].v5!.referenceCountId!,
    at: '2026-10-23T16:05:00Z',
    by: admin.id,
    eventId: crypto.randomUUID(),
  });
  const at = '2026-10-24T16:00:00Z';
  expect(purchasePlan(s, at).rows.find((r) => r.id === 'supply:pitillo-cuchara')?.demand ?? 0).toBe(0);
  expect(inventoryForecast(s, at).find((r) => r.id === 'supply:pitillo-cuchara')?.days).toBeNull();
});
it('la receta aprobada para una fecha cambia al llegar ese día sin reescribir ventas anteriores', () => {
  let s = activate();
  const old = order(s);
  s = run(old.state, 'pay', { orderId: old.order.id, deliver: true }).state;
  const proposal = run(
    s,
    'v4',
    { action: 'recipe', sizeId: s.sizes[0].id, recipe: { 'supply:cintas': 7 }, effectiveOn: '2026-10-24' },
    admin,
  );
  s = run(
    proposal.state,
    'resolve_change',
    { requestId: proposal.result.referenceId, approve: true },
    other,
  ).state;
  expect(candyRecipe(s, s.sizes[0].id)['supply:cintas']).toBe(1);
  const at = '2026-10-24T15:00:00Z';
  const oldShift = s.shifts.find((shift) => shift.status === 'open')!;
  oldShift.status = 'closed';
  oldShift.closedAt = at;
  const newShiftId = crypto.randomUUID();
  s.shifts.push({
    ...oldShift,
    id: newShiftId,
    status: 'open',
    openedAt: at,
    requestedAt: at,
    closedAt: undefined,
    businessDate: undefined,
    operationalCutoffMinutes: undefined,
    operationalExpiresAt: undefined,
  });
  const created = applyCommand(
    s,
    cmd('create_order', { lines: [{ sizeId: s.sizes[0].id, flavorId: ids.flavor, quantity: 1 }] }, cashier, {
      at,
      shiftId: newShiftId,
      configVersion: s.settings[0].version,
    }),
    cashier,
    at,
  );
  s = applyCommand(
    created.state,
    cmd('pay', { orderId: created.result.referenceId, deliver: true }, cashier, {
      at,
      shiftId: newShiftId,
      configVersion: created.state.settings[0].version,
    }),
    cashier,
    at,
  ).state;
  expect(s.orders.at(-1)?.lines[0].candyRecipe?.['supply:cintas']).toBe(7);
  expect(s.orders.find((o) => o.id === old.order.id)?.lines[0].candyRecipe?.['supply:cintas']).toBe(1);
  expect(s.settings[0].v5?.scheduledCatalog).toHaveLength(0);
  expect(s.audit.filter((a) => a.action === 'catalog_effective')).toHaveLength(1);
});
it('las aperturas consecutivas no generan falsas alertas de merma de dulces', () => {
  let s = activate(ready(), 10);
  for (let i = 0; i < 3; i++)
    s.bags.push({
      id: crypto.randomUUID(),
      flavorId: 'candy:supply:cintas',
      ounces: 520,
      openedAt: NOW,
      exhaustedAt: NOW,
      by: cashier.id,
      shiftId: ids.shift,
      candyLot: {
        candyId: 'supply:cintas',
        presentationId: 'supply:cintas',
        unitCost: 1,
        loss: 10,
        sold: 510,
      },
    });
  s = run(s, 'v4', { action: 'open_candy', presentationId: 'supply:cintas', shiftId: ids.shift }).state;
  const silent = run(s, 'v4', {
    action: 'open_candy',
    presentationId: 'supply:cintas',
    shiftId: ids.shift,
  }).state;
  expect(silent.notifications.some((n) => n.type === 'rendimiento_dulces')).toBe(false);
  s.settings[0].v5!.candyAlertsEnabled = true;
  s = run(s, 'v4', { action: 'open_candy', presentationId: 'supply:cintas', shiftId: ids.shift }).state;
  expect(s.notifications.some((n) => n.type === 'rendimiento_dulces')).toBe(false);
});
