import { cmd, order } from './support/fixture.ts';
import { cashExpected } from '../src/domain/engine.ts';
import { closingProposal } from '../src/domain/v4-closing.ts';
import { expect, it } from 'vitest';
import { fixture, ids, run, admin, other, cashier, NOW } from './support/fixture.ts';

const sealed = `sealed_bag:${ids.flavor}`;

function closedWithCount(items: number, expected: number) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v5 = { activatedAt: '2026-10-22T10:00:00.000Z' };
  state.stock = [
    {
      id: 'sealed-stock',
      article: sealed,
      quantity: Math.max(items, expected),
      reason: 'initial',
      referenceId: ids.shift,
      at: '2026-10-23T14:00:00.000Z',
      by: admin.id,
      eventId: 'sealed-stock-event',
    },
  ];
  const countId = 'closing-count-v6';
  state.counts = [
    {
      id: countId,
      kind: 'closing',
      shiftId: ids.shift,
      by: cashier.id,
      at: NOW,
      cash: 100,
      expectedCash: 100,
      items: { [sealed]: items },
      expectedItems: { [sealed]: expected },
      differences: { [sealed]: items - expected },
      notes: 'Conteo de prueba',
    },
  ];
  state.shifts[0].status = 'closed';
  state.shifts[0].closedAt = NOW;
  state.shifts[0].closingCountId = countId;
  return state;
}

it('solo descuenta daños del turno recibidos después del conteo y conserva la primera auditoría', () => {
  const state = closedWithCount(7, 10);
  const cutoff = '2026-10-23T16:01:00.000Z';
  const later = '2026-10-23T16:02:00.000Z';
  state.counts[0].receivedAt = cutoff;
  const damage = {
    id: 'damage',
    type: 'damage' as const,
    status: 'approved' as const,
    by: cashier.id,
    at: NOW,
    referenceId: ids.shift,
    notes: 'Daño',
  };
  state.requests = [
    damage,
    { ...damage, id: 'other', referenceId: 'other-shift' },
    { ...damage, id: 'void', type: 'void' },
  ];
  const audit = {
    id: 'a',
    eventId: 'late',
    receivedAt: later,
    at: NOW,
    by: admin.id,
    deviceId: ids.device,
    action: 'review',
    detail: '',
  };
  state.audit = [
    audit,
    { ...audit, id: 'b', eventId: 'at-cutoff', receivedAt: cutoff },
    { ...audit, id: 'c', eventId: 'at-cutoff' },
    { ...audit, id: 'd', eventId: 'early', receivedAt: NOW },
  ];
  const move = {
    ...state.stock[0],
    reason: 'approved_damage',
    referenceId: damage.id,
    eventId: 'late',
    quantity: -1,
  };
  state.stock.push(
    ...[
      {},
      { quantity: -2 },
      { article: 'unknown' },
      { reason: 'sale' },
      { referenceId: 'other' },
      { referenceId: 'void' },
      { eventId: 'missing' },
      { eventId: 'early' },
      { eventId: 'at-cutoff' },
    ].map((changes, i) => ({ ...move, ...changes, id: 'movement-' + i })),
  );
  const payload = { action: 'closing_proposal', shiftId: ids.shift, notes: 'Revisión de daños' };
  const review = run(state, 'v4', payload, admin).state.shifts[0].v4Reviews![0];
  expect(review.expected.items).toEqual({ [sealed]: 7 });
  expect(review.count.differences).toEqual({ [sealed]: 0 });
  expect(state.counts[0].expectedItems).toEqual({ [sealed]: 10 });
  const expectedPreview = { ...review.expected, items: { [sealed]: 10 } };
  expect(() => run(state, 'v4', { ...payload, expectedPreview }, admin)).toThrow(/El cierre cambió/);
});

it('revisa los daños sin volver a recorrer la auditoría por cada movimiento', () => {
  const state = closedWithCount(10, 10);
  let reads = 0;
  state.audit = Array.from({ length: 200 }, (_, i) => ({
    id: 'audit-' + i,
    get eventId() {
      reads++;
      return 'event-' + i;
    },
    by: admin.id,
    deviceId: ids.device,
    at: NOW,
    receivedAt: NOW,
    action: 'review',
    detail: '',
  }));
  state.requests = [
    {
      id: 'damage',
      type: 'damage',
      status: 'approved',
      by: cashier.id,
      at: NOW,
      referenceId: ids.shift,
      notes: 'Daño',
    },
  ];
  state.stock = state.audit.map((_, i) => ({
    ...state.stock[0],
    id: 'stock-' + i,
    reason: 'approved_damage',
    referenceId: 'damage',
    quantity: -1,
    eventId: 'event-' + i,
  }));
  const command = cmd(
    'v4',
    { action: 'closing_proposal', shiftId: ids.shift, notes: 'Cierre del turno' },
    admin,
  );
  closingProposal({ state, command, actor: admin, at: NOW });
  expect(state.shifts[0].v4Reviews![0].expected.items[sealed]).toBe(10);
  expect(reads).toBeLessThanOrEqual(4 * state.audit.length);
});

it.each(['open', 'provisional'] as const)(
  'distingue el cierre sin enviar (%s) de la revisión propia',
  (status) => {
    const state = closedWithCount(0, 0);
    state.shifts[0].status = status;
    expect(() =>
      run(
        state,
        'v4',
        {
          action: 'closing_proposal',
          shiftId: ids.shift,
          notes: 'Todo bien',
        },
        admin,
      ),
    ).toThrow(/Falta enviar el cierre.*entrega de efectivo/);
    expect(state.shifts[0].v4Reviews).toBeUndefined();
  },
);

it('reserva el aviso de otro administrador para quien operó la caja, no para quien autorizó la apertura', () => {
  const state = closedWithCount(0, 0);
  expect(state.shifts[0].authorizedBy).toBe(admin.id);
  const payload = { action: 'closing_proposal', shiftId: ids.shift, notes: 'Todo bien' };
  expect(run(state, 'v4', payload, admin).state.shifts[0].closingReview?.status).toBe('approved');
  state.shifts[0].cashierId = admin.id;
  expect(() => run(state, 'v4', payload, admin)).toThrow(/Otro administrador/);
});

it('explica un cierre archivado o un turno ausente sin atribuirlo al administrador', () => {
  const state = closedWithCount(0, 0);
  const payload = { action: 'closing_proposal', shiftId: ids.shift, notes: 'Todo bien' };
  state.shifts[0].closingArchive = { at: NOW, by: admin.id, notes: 'Archivo', replacementCountId: 'otro' };
  expect(() => run(state, 'v4', payload, admin)).toThrow(/archivado/);
  expect(() => run(state, 'v4', { ...payload, shiftId: 'ausente' }, admin)).toThrow(/Turno no disponible/);
});

it('deja una propuesta pendiente sin mutar negocio y rechazarla no crea una bolsa', () => {
  const state = closedWithCount(0, 1);
  const before = JSON.stringify({
    stock: state.stock,
    orders: state.orders,
    payments: state.payments,
    bags: state.bags,
    packages: state.packages,
    counts: state.counts,
  });
  const pending = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      cash: 99,
      notes: 'Revisión',
      corrections: [
        {
          kind: 'sale_add',
          sizeId: state.sizes[0].id,
          flavorId: ids.flavor,
          alcohol: true,
          method: 'cash',
          notes: 'Venta de prueba',
        },
      ],
    },
    admin,
  ).state;

  expect(
    JSON.stringify({
      stock: pending.stock,
      orders: pending.orders,
      payments: pending.payments,
      bags: pending.bags,
      packages: pending.packages,
      counts: pending.counts,
    }),
  ).toBe(before);
  expect(pending.shifts[0].v4Reviews?.at(-1)).toMatchObject({
    status: 'pending',
    stagedCommand: { payload: { action: 'closing_proposal' } },
  });

  const rejected = run(
    pending,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
      approve: false,
      notes: 'No aprobado',
    },
    other,
  ).state;
  expect(rejected.bags).toEqual([]);
  expect(rejected.stock).toEqual(state.stock);
  expect(rejected.shifts[0].v4Reviews?.at(-1)?.status).toBe('rejected');
});

it('re-ejecuta una propuesta pendiente una sola vez al aprobarla', () => {
  const state = closedWithCount(0, 1);
  const pending = run(
    state,
    'v4',
    { action: 'closing_proposal', shiftId: ids.shift, cash: 99, notes: 'Revisión', corrections: [] },
    admin,
  ).state;
  const approved = run(
    pending,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Confirmado',
    },
    other,
  ).state;

  expect(approved.bags).toHaveLength(1);
  expect(approved.bags[0]).toMatchObject({ source: 'count', flavorId: ids.flavor });
  expect(approved.stock.filter((movement) => movement.reason === 'open_bag')).toHaveLength(2);
  expect(approved.shifts[0].v4Reviews?.map((proposal) => proposal.status)).toEqual(['approved']);
  expect(approved.shifts[0].v4Reviews?.[0]).toMatchObject({ by: admin.id, reviewedBy: other.id });
  expect(() =>
    run(
      approved,
      'v4',
      {
        action: 'closing_resolve',
        shiftId: ids.shift,
        proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
        approve: true,
        notes: 'Duplicado',
      },
      other,
    ),
  ).toThrow(/propuesta de cierre cambió/);
});

it('no anula una segunda bolsa cuando opening_remove ya explica el sobrante', () => {
  const state = closedWithCount(1, 0);
  state.stock[0].quantity = 2;
  state.bags = [
    {
      id: 'bag-one',
      flavorId: ids.flavor,
      ounces: 199,
      openedAt: '2026-10-23T14:30:00.000Z',
      by: cashier.id,
      shiftId: ids.shift,
    },
    {
      id: 'bag-two',
      flavorId: ids.flavor,
      ounces: 199,
      openedAt: '2026-10-23T14:40:00.000Z',
      by: cashier.id,
      shiftId: ids.shift,
    },
  ];
  const pending = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      notes: 'Apertura corregida',
      corrections: [{ kind: 'opening_remove', openingId: 'bag-one', notes: 'Apertura duplicada' }],
    },
    admin,
  ).state;
  expect(pending.bags.map((bag) => bag.voidedAt)).toEqual([undefined, undefined]);

  const approved = run(
    pending,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Confirmado',
    },
    other,
  ).state;
  expect(approved.bags[0].voidedAt).toBeTruthy();
  expect(approved.bags[1].voidedAt).toBeUndefined();
});

it('ejecuta una sola vez los efectos tardíos de una anulación al aprobar el cierre staged', () => {
  const created = order(fixture());
  let state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  state.settings[0].v4Enabled = true;
  const countId = crypto.randomUUID();
  const expected = cashExpected(state, ids.shift);
  state.counts.push({
    id: countId,
    kind: 'closing',
    shiftId: ids.shift,
    by: cashier.id,
    at: NOW,
    cash: expected,
    expectedCash: expected,
    items: {},
    expectedItems: {},
    differences: {},
    notes: '',
  });
  state.shifts[0].status = 'closed';
  state.shifts[0].closedAt = NOW;
  state.shifts[0].closingCountId = countId;
  state.shifts[0].closingReview = { status: 'pending' };
  const pending = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      notes: 'Anulación comprobada',
      corrections: [{ kind: 'sale_void', orderId: created.order.id, notes: 'Verificado' }],
    },
    admin,
  ).state;
  const approved = run(
    pending,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Confirmado',
    },
    other,
  ).state;
  expect(approved.orders.find((o) => o.id === created.order.id)?.status).toBe('voided');
  expect(approved.shifts[0].cashCorrections).toHaveLength(1);
});

it('un cierre aprobado infiere paquete de dulce sin pérdida y sin tocar negocio mientras espera aprobación', () => {
  const state = closedWithCount(0, 1);
  const pack = 'candy_pack:pack',
    candy = 'supply:cintas';
  state.settings[0].v5!.presentations = [
    { id: 'pack', candyId: candy, name: 'Cintas', contents: 520, cost: 20000, active: true },
  ];
  state.counts[0].items = { [pack]: 0 };
  state.counts[0].expectedItems = { [pack]: 1 };
  state.counts[0].differences = { [pack]: -1 };
  state.stock = state.stock.map((m) => ({ ...m, article: pack }));
  const pending = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      cash: 99,
      notes: 'Se abrió un paquete sin registrar',
      corrections: [],
    },
    admin,
  ).state;
  expect(pending.bags).toHaveLength(0);
  const approved = run(
    pending,
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: pending.shifts[0].v4Reviews!.at(-1)!.id,
      approve: true,
      notes: 'Verificado',
    },
    other,
  ).state;
  expect(
    approved.bags.filter((b) => b.candyLot?.presentationId === 'pack' && b.source === 'count'),
  ).toHaveLength(1);
  expect(approved.stock.filter((m) => m.article === candy).reduce((n, m) => n + m.quantity, 0)).toBe(520);
  expect(approved.requests.some((r) => r.merma?.article === pack)).toBe(false);
});
