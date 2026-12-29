import { expect, it } from 'vitest';
import {
  applyCommand,
  articles,
  stockBalances,
  cashExpected,
  openingExpectedCash,
  closingBaseLimit,
} from '../src/domain/engine.ts';
import { fixture, order, run, cmd, admin, other, cashier, support, ids, NOW } from './support/fixture.ts';
import type { State } from '../src/domain/types.ts';
function ready() {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  s.stock = articles(s).map((a) => ({
    id: crypto.randomUUID(),
    article: a.id,
    quantity: 1000,
    reason: 'initial',
    at: NOW,
    by: admin.id,
    referenceId: ids.shift,
    eventId: crypto.randomUUID(),
  }));
  return s;
}
function closed(s: State) {
  const id = crypto.randomUUID(),
    balance = stockBalances(s);
  s.counts.push({
    id,
    kind: 'closing',
    shiftId: ids.shift,
    by: cashier.id,
    at: NOW,
    cash: cashExpected(s, ids.shift),
    expectedCash: cashExpected(s, ids.shift),
    items: balance,
    expectedItems: { ...balance },
    differences: {},
    difference: 0,
    notes: '',
  });
  s.shifts[0].status = 'closed';
  s.shifts[0].closedAt = NOW;
  s.shifts[0].closingCountId = id;
  return s;
}
it('cambia tamaño y receta y permite rechazar toda la corrección sin dejar movimientos netos', () => {
  const created = order(ready());
  let s = closed(run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state);
  const baseline = stockBalances(s),
    line = s.orders[0].lines[0],
    target = s.sizes.find((size) => size.ounces === 24)!;
  s = run(
    s,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      notes: 'Sirvieron 24 oz',
      corrections: [
        {
          kind: 'sale_change',
          lineId: line.id,
          sizeId: target.id,
          method: 'cash',
          notes: 'Verificado en cámaras',
        },
      ],
    },
    admin,
  ).state;
  expect(s.orders[0].lines[0].sizeId).not.toBe(target.id);
  expect(s.orders[0].candyConsumption?.['supply:minichicles']).toBe(1);
  s = run(
    s,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: s.shifts[0].v4Reviews!.at(-1)!.id,
      approve: false,
      notes: 'La cámara confirmó el tamaño original',
    },
    other,
  ).state;
  for (const [article, n] of Object.entries(baseline)) expect(stockBalances(s)[article]).toBeCloseTo(n);
});
it('una venta de cierre incluye los dulces de la adición y los devuelve al anularla', () => {
  let s = closed(ready());
  const target = s.sizes.find((size) => size.ounces === 24)!;
  s = run(
    s,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      notes: 'Venta de 24 oz no registrada',
      corrections: [
        {
          kind: 'sale_add',
          sizeId: target.id,
          flavorId: ids.flavor,
          alcohol: true,
          method: 'cash',
          additions: [{ id: 'todos', quantity: 1 }],
          notes: 'Vaso servido con dulces',
        },
      ],
    },
    admin,
  ).state;
  expect(s.orders).toHaveLength(0);
  s = run(
    s,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: s.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Venta verificada',
    },
    other,
  ).state;
  expect(s.orders[0].candyConsumption?.['supply:minichicles']).toBe(3);
  const asked = run(
    s,
    'request_void',
    {
      voidReason: 'Otro',
      orderId: s.orders[0].id,
      notes: 'La venta estaba duplicada',
      evidenceId: ids.photo,
    },
    admin,
  );
  s = run(
    asked.state,
    'resolve_request',
    { requestId: asked.result.referenceId, approve: true },
    other,
  ).state;
  expect(stockBalances(s)['supply:minichicles']).toBe(1000);
});
it('la revisión posterior exige otra persona y solo ajusta hoy cuando se solicita', () => {
  let s = closed(ready());
  s.shifts[0].closingReview = { status: 'approved', countId: s.shifts[0].closingCountId };
  const original = structuredClone(s.counts),
    article = 'cup:' + s.sizes[0].id;
  const activeFlavors = s.flavors.filter((flavor) => flavor.active);
  const liquid = 'liquid:' + activeFlavors[0].id;
  const ounces = (s.sizes[0].ounces * 2) / activeFlavors.length;
  const before = stockBalances(s)[article];
  const beforeLiquid = stockBalances(s)[liquid] ?? 0;
  s = run(
    s,
    'v4',
    {
      action: 'closing_postreview',
      shiftId: ids.shift,
      findings: { [article]: -2 },
      notes: 'Faltaron dos vasos',
      evidenceNotes: 'Cámaras de las 17:00',
      adjustToday: false,
    },
    admin,
  ).state;
  expect(() =>
    run(
      s,
      'v4',
      {
        action: 'closing_resolve',
        shiftId: ids.shift,
        proposalId: s.shifts[0].v4Reviews!.at(-1)!.id,
        approve: true,
        notes: 'Confirmo',
      },
      admin,
    ),
  ).toThrow();
  s = run(
    s,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: s.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Prueba verificada',
    },
    other,
  ).state;
  expect(stockBalances(s)[article]).toBe(before);
  expect(s.counts).toEqual(original);
  const loss = s.requests.find((r) => r.merma?.posterior)!;
  expect(loss.merma).toMatchObject({
    quantity: 2,
    shiftId: ids.shift,
    saleValue: s.sizes[0].alcoholPrice,
    components: { [liquid]: ounces },
  });
  expect(stockBalances(s)[liquid]).toBeCloseTo(beforeLiquid - ounces);
  s = run(
    s,
    'v4',
    {
      action: 'reconcile',
      mermaId: loss.id,
      kind: 'empty',
      notes: 'La grabación muestra vasos vacíos',
    },
    admin,
  ).state;
  expect(stockBalances(s)[liquid]).toBeCloseTo(beforeLiquid);
});
it('volver a registrar un cobro recupera una sola venta y un único consumo de dulces', () => {
  const created = order(ready());
  let s = created.state;
  const original = cmd(
    'pay',
    { orderId: created.order.id, expectedVersion: 1, expectedTotal: created.order.total, deliver: true },
    cashier,
  );
  const id = crypto.randomUUID();
  s.requests.push({
    id,
    type: 'sync',
    by: cashier.id,
    at: NOW,
    status: 'pending',
    notes: 'Conflicto de versión',
    originalCommand: original,
  });
  const payload = {
    action: 'sync_reregister',
    requestId: id,
    notes: 'Comprobante y entrega verificados',
    verified: true,
  };
  expect(() => run(s, 'v4', payload, support)).toThrow(/responsable/);
  expect(() => run(s, 'v4', payload, { ...cashier, permissions: { payments: false } })).toThrow(/permiso/);
  s = run(s, 'v4', payload, cashier).state;
  expect(s.payments).toHaveLength(1);
  expect(s.orders[0].status).toBe('paid');
  expect(stockBalances(s)['supply:minichicles']).toBe(999);
  const stock = s.stock.length;
  s = run(s, 'v4', payload, other).state;
  expect(s.payments).toHaveLength(1);
  expect(s.stock).toHaveLength(stock);
  expect(s.requests.find((r) => r.id === id)?.resolutionAction).toBe('reregister');
});
function returnSource() {
  const s = closed(ready()),
    count = s.counts[0];
  count.cash = 5000;
  s.shifts[0].retained = 4000;
  s.shifts[0].closingReview = { status: 'approved', countId: count.id };
  const id = crypto.randomUUID();
  s.shifts[0].closingFlow = {
    versions: [{ at: NOW, countId: count.id, retained: 4000, sent: 1000, transferId: id }],
  };
  s.transfers.push({
    id,
    by: cashier.id,
    recipientId: admin.id,
    from: 'cash:' + ids.shift,
    to: ids.location,
    amount: 1000,
    status: 'in_transit',
    at: NOW,
    executedAt: NOW,
    executedBy: cashier.id,
    type: 'transfer',
    votes: [],
    notes: 'Entrega de cierre',
    shiftId: ids.shift,
  });
  return { s, id };
}
it('declinar con origen cerrado acredita la caja abierta y conserva el esperado del turno anterior', () => {
  let { s, id } = returnSource();
  const activeId = crypto.randomUUID();
  s.shifts.push({ ...fixture().shifts[0], id: activeId, base: 100 });
  const expected = cashExpected(s, ids.shift);
  s = run(
    s,
    'cancel_transfer',
    {
      transferId: id,
      cashRestored: true,
      returnTo: 'cash:' + activeId,
      notes: 'El dinero volvió físicamente',
    },
    admin,
  ).state;
  expect(cashExpected(s, ids.shift)).toBe(expected);
  expect(cashExpected(s, activeId)).toBe(1100);
  expect(closingBaseLimit(s, s.shifts[1])).toBe(
    (s.settings[0].maxClosingBase ?? s.settings[0].cashLimit) + 1000,
  );
});
it('la devolución reservada para la próxima base se asigna una sola vez al autorizar la apertura', () => {
  let { s, id } = returnSource();
  s = run(
    s,
    'cancel_transfer',
    { transferId: id, cashRestored: true, returnTo: 'next_opening', notes: 'Vuelve a la próxima base' },
    admin,
  ).state;
  expect(openingExpectedCash(s)).toBe(5000);
  const asked = applyCommand(s, cmd('request_shift', {}, cashier, { shiftId: undefined }), cashier, NOW);
  s = asked.state;
  s = run(s, 'authorize_shift', { shiftId: asked.result.referenceId }, other).state;
  expect(s.shifts.at(-1)?.base).toBe(5000);
  expect(s.shifts.at(-1)?.cashReturnAllowance).toBe(1000);
  expect(s.transfers[0].cancellation?.appliedToShiftId).toBe(asked.result.referenceId);
});
