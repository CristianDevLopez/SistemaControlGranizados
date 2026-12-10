import { expect, it } from 'vitest';
import { fixture, admin, cashier, support, ids, cmd, NOW, order, run } from './support/fixture.ts';
import { applyCommand, redactState } from '../src/domain/engine.ts';
import { operationalHistory } from '../src/domain/operational-history.ts';
import { addDays } from '../src/domain/business-date.ts';
import { defaultLogistics, orderLogistics, orderAmounts, purchasePlan } from '../src/domain/purchase-plan.ts';
import { supplierDocuments, supplierOrderAmounts } from '../src/lib/supplier-order.ts';
import type { State } from '../src/domain/types.ts';

const day = '2026-12-02',
  at = day + 'T20:00:00.000Z';
function stock(article: string, quantity: number, time = at, reason = 'purchase') {
  return {
    article,
    quantity,
    at: time,
    reason,
    referenceId: 'fixture',
    id: crypto.randomUUID(),
    by: admin.id,
    eventId: crypto.randomUUID(),
  };
}
function sales() {
  const s = fixture();
  s.flavors.push({ ...s.flavors[1], id: 'third', name: 'Tercer sabor' });
  const template = order(s).order;
  s.settings[0].v5 = { activatedAt: '2026-12-01T19:00:00.000Z', safetyDays: 2, deliveryDays: 5 };
  s.settings[0].bagOunces = 200;
  for (const days of [0, 7, 14, 21, 28]) {
    const businessDate = addDays(day, -days);
    const t = businessDate + 'T19:00:00.000Z';
    const line = {
      ...template.lines[0],
      quantity: 60,
      recipe: { cups: 1, beers: 0, ounces: 12 },
      candyRecipe: { 'supply:bombones': 2 },
    };
    s.orders.push({
      ...template,
      id: crypto.randomUUID(),
      status: 'paid',
      createdAt: t,
      paidAt: t,
      businessDate,
      lines: [
        { ...line, flavorIds: [ids.flavor, ids.plain, 'third'] },
        { ...line, quantity: 20, flavorIds: [ids.plain, 'third'] },
      ],
    });
  }
  return s;
}
const item = (s: State, id: string, horizon = 8) =>
  purchasePlan(s, at, horizon).rows.find((r) => r.id === id)!;
it('V64-04 · usa ventas por día operativo anteriores al arqueo, recetas congeladas y mezclas de dos y tres', () => {
  const s = sales(),
    id = 'sealed_bag:' + ids.flavor;
  s.sizes[0].ounces = 99;
  const sale = s.orders.at(-1)!;
  s.orders.push({ ...sale, id: crypto.randomUUID(), businessDate: day, status: 'voided' });
  expect(item(s, id).demand).toBeCloseTo((60 * 12) / 3 / 200);
  expect(item(s, 'sealed_bag:' + ids.plain).demand).toBeCloseTo(((60 * 12) / 3 + (20 * 12) / 2) / 200);
  expect(item(s, 'package:' + s.sizes[0].id).demand).toBeCloseTo((80 * 1.04) / 20);
  s.stock.push(stock(id, -3, at, 'open_bag'), stock(id, 3, at, 'open_bag_void'));
  expect(item(s, id).demand).toBeCloseTo(1.2);
  expect(purchasePlan(s, at).rows.some((r) => r.id.startsWith('liquid:'))).toBe(false);
  expect(purchasePlan(s, at, 44)).toMatchObject({ target: '2027-01-15', nextOrder: '2027-01-08' });
  expect(purchasePlan(s, '2026-12-03T08:00:00.000Z').today).toBe(day);
  expect(() => purchasePlan(s, at, 7)).toThrow();
  expect(() => purchasePlan(s, at, 91)).toThrow();
});
it('V64-04 · cuenta jornadas abiertas sin ventas y usa fechas del turno para tickets antiguos', () => {
  const s = sales();
  s.orders = s.orders.slice(0, 1);
  s.orders[0].businessDate = undefined;
  s.orders[0].paidAt = '2026-12-02T07:00:00.000Z';
  s.shifts[0].businessDate = '2026-12-01';
  s.shifts.push({ ...s.shifts[0], id: 'zero', businessDate: '2026-11-24' });
  const p = purchasePlan(s, '2026-12-02T08:00:00.000Z', 8);
  expect(p.today).toBe('2026-12-01');
  expect(p.rows.find((r) => r.id === 'sealed_bag:' + ids.flavor)?.demand).toBeCloseTo(0.6);
});
it('V64-04 · descuenta el fondo una vez por tanque, suma lo comprado localmente y respeta múltiplos y faltantes', () => {
  const s = sales(),
    id = 'sealed_bag:' + ids.flavor,
    pack = 'package:' + s.sizes[0].id;
  s.stock.push(
    stock(id, 3),
    stock('liquid:' + ids.flavor, 150),
    stock(pack, 2),
    stock('cup:' + s.sizes[0].id, 10),
  );
  expect(item(s, id)).toMatchObject({ balance: 3.5, suggested: 0 });
  expect(item(s, pack)).toMatchObject({ balance: 2.5, suggested: 2 });
  expect(item(s, id, 90).suggested % 4).toBe(0);
  expect(item(s, id, 90).suggested).toBeGreaterThan(item(s, id, 8).suggested);
  expect(purchasePlan(s, at, 8).local).toContain(s.flavors[1].name);
  const withoutStock = purchasePlan(sales(), at, 8);
  expect(withoutStock.rows.find((r) => r.id === id)).toMatchObject({
    until: day,
    orderBy: '2026-11-25',
    suggested: 4,
  });
  // Una caja parcialmente llena se cobra completa, incluso al editar el múltiplo de compra.
  expect(orderLogistics(defaultLogistics, 5, true)).toMatchObject({
    boxes: 2,
    commission: 25000,
    freight: 40000,
    otherFreight: 150000,
    total: 215000,
  });
  expect(orderLogistics(defaultLogistics, 0, false).total).toBe(0);
});
it('V64-04 · usa paquetes medidos en intervalos limpios y conserva receta cuando no hay medición', () => {
  const s = sales(),
    id = 'supply:bombones';
  s.settings[0].v5!.activatedAt = '2026-11-01T05:00:00.000Z';
  const open = (key: string, t: string) => ({
    id: key,
    flavorId: 'candy:' + id,
    openedAt: t,
    ounces: 48,
    by: admin.id,
    candyLot: { candyId: id, presentationId: id, unitCost: 100 },
  });
  s.bags = [open('a', '2026-11-25T12:00:00.000Z'), open('b', '2026-11-26T12:00:00.000Z')];
  s.stock.push(stock(id, -24, '2026-11-25T20:00:00.000Z', 'candy_sale'));
  expect(item(s, 'candy_pack:' + id)).toMatchObject({ measuredYield: true });
  expect(item(s, 'candy_pack:' + id).demand).toBeCloseTo(160 / 24);
  s.bags[0].voidedAt = at;
  expect(item(s, 'candy_pack:' + id).demand).toBeCloseTo(160 / 48);
});
it('V64-04/05 · última compra y cantidades manuales alimentan costo, flete y archivos sin datos internos', () => {
  const s = sales(),
    id = 'sealed_bag:' + ids.flavor;
  const shipment = {
    id: 'receipt',
    by: admin.id,
    from: 'Medellín' as const,
    supplier: 'Proveedor',
    at: NOW,
    items: [{ article: id, quantity: 4, unitCost: 11 }],
    status: 'received' as const,
    notes: '',
  };
  s.shipments = [
    {
      ...shipment,
      at: '2026-12-02T19:59:00Z',
      status: 'voided',
      items: [{ article: id, quantity: 1, unitCost: 99 }],
    },
    { ...shipment, at: '2026-12-02T14:30:00-05:00', items: [{ article: id, quantity: 1, unitCost: 21 }] },
    { ...shipment, at: '2026-12-02T19:00:00Z' },
    { ...shipment, at: '2026-12-02T16:00:00-05:00', items: [{ article: id, quantity: 1, unitCost: 42 }] },
  ];
  expect(item(s, id).unitCost).toBe(21);
  const rows = purchasePlan(s, at, 8).rows;
  const overrides = Object.fromEntries(rows.map((r) => [r.id, 0]));
  overrides[id] = 12;
  expect(() => orderAmounts(rows, { ...overrides, [id]: 11 }, defaultLogistics)).toThrow();
  const actual = orderAmounts(rows, overrides, defaultLogistics);
  expect(actual.total).toBe(120252);
  expect(actual.missing).toEqual([]);
  const docs = supplierDocuments(
    actual.selected,
    [{ id: 'frolix', name: 'Frolix' }],
    '',
    day,
    '  Entrega de prueba  ',
  );
  expect(docs).toEqual([
    {
      supplier: 'Frolix',
      day,
      note: 'Entrega de prueba',
      items: [{ name: s.flavors[0].name, quantity: 12, unit: 'bolsas' }],
    },
  ]);
});
it('V64-05 · configuración y descargas quedan auditadas, privadas y con un solo registro por reintento', () => {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  const newId = crypto.randomUUID();
  const configured = run(
    s,
    'v4',
    { action: 'purchase_configure', section: 'supplier', newId, name: 'Vasos de prueba' },
    admin,
  ).state;
  expect(configured.audit.at(-1)?.change?.after).toBeDefined();
  const articleId = 'package:' + s.sizes[0].id;
  const active = run(
    configured,
    'v4',
    { action: 'purchase_configure', section: 'article', articleId, supplierId: newId, multiple: 2 },
    admin,
  ).state;
  const payload = { action: 'purchase_download', items: [{ id: articleId, supplierId: newId, quantity: 6 }] };
  const command = cmd('v4', payload, admin);
  const result = applyCommand(active, command, admin, NOW);
  const retried = applyCommand(result.state, command, admin, NOW);
  expect(retried.state.audit.filter((a) => a.purchaseDownloads)).toHaveLength(1);
  expect(operationalHistory(retried.state).audit.at(-1)?.purchaseDownloads?.[0]).toMatchObject({
    supplier: 'Vasos de prueba',
    count: 1,
  });
  for (const actor of [cashier, support]) {
    expect(() => run(active, 'v4', payload, actor)).toThrow();
    expect(() =>
      run(active, 'v4', { action: 'purchase_configure', section: 'supplier', name: 'X', newId }, actor),
    ).toThrow();
    const visible = redactState(retried.state, actor);
    const purchase = visible.settings[0].purchase;
    if (actor.id === cashier.id) {
      expect(purchase?.suppliers).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: newId, name: 'Vasos de prueba' })]),
      );
      expect(purchase?.articles).toBeUndefined();
      expect(purchase?.logistics).toBeUndefined();
    } else expect(purchase).toBeUndefined();
    expect(visible.audit).toHaveLength(0);
  }
  expect(() =>
    run(active, 'v4', { ...payload, items: [{ id: articleId, supplierId: 'frolix', quantity: 6 }] }, admin),
  ).toThrow();
});

it('Frolix recibe cantidades por sabor en cajas y bolsas sobrantes', () => {
  const items = [
    { id: 'sealed_bag:fresa', name: 'Fresa Boom', quantity: 36, unit: 'bolsas', supplierId: 'frolix' },
    { id: 'sealed_bag:perla', name: 'Perla Negra', quantity: 4, unit: 'bolsas', supplierId: 'frolix' },
  ];
  const [doc] = supplierDocuments(items, [{ id: 'frolix', name: 'Frolix' }], '', '2026-12-07', '', 4);
  expect(supplierOrderAmounts(doc)).toEqual({ amounts: ['9 cajas', '1 caja'], total: '10 cajas' });
  doc.items[0].quantity = 9;
  expect(supplierOrderAmounts(doc)).toEqual({
    amounts: ['2 cajas y 1 bolsa', '1 caja'],
    total: '3 cajas · 1 bolsa',
  });
  expect(items[0].quantity).toBe(36);
});
