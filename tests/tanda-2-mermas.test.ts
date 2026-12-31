import { expect, it } from 'vitest';
import { applyCommand, stockBalances } from '../src/domain/engine.ts';
import { lostSaleValue } from '../src/domain/mermas.ts';
import { surplusChoices } from '../src/domain/loss-surplus.ts';
import { lossCostBreakdown, revalueCurrentMonthLosses } from '../src/domain/loss-valuation.ts';
import { servedCupLoss } from '../src/domain/v4-runtime.ts';
import type { Count, Request, State } from '../src/domain/types.ts';
import { admin, approveChange, cashier, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

const closingAt = '2026-10-23T15:00:00.000Z';
const openingAt = '2026-10-23T15:30:00.000Z';
const liquid = 'liquid:' + ids.flavor;
const sealed = 'sealed_bag:' + ids.flavor;

function scenario(items: Record<string, number> = {}, expected = items) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].cupPackageUnits = 20;
  const size = state.sizes.find((size) => size.ounces === 12)!;
  size.alcoholPrice = 14000;
  const cup = 'cup:' + size.id,
    pack = 'package:' + size.id;
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'closing',
    by: cashier.id,
    shiftId: ids.shift,
    at: closingAt,
    notes: 'Conteo ficticio',
    items,
    expectedItems: expected,
    differences: Object.fromEntries(Object.entries(items).map(([id, n]) => [id, n - expected[id]])),
  };
  state.counts.push(count);
  Object.assign(state.shifts[0], {
    status: 'closed',
    closedAt: closingAt,
    closingCountId: count.id,
    closingReview: { status: 'approved', countId: count.id },
  });
  return { state, count, size, cup, pack };
}

function stock(state: State, article: string, quantity: number, at = closingAt) {
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    at,
    by: admin.id,
    article,
    quantity,
    reason: 'initial',
    referenceId: ids.shift,
  });
}

function approvedLoss(
  state: State,
  article: string,
  count: Count,
  data: Partial<NonNullable<Request['merma']>> = {},
) {
  const request: Request = {
    id: crypto.randomUUID(),
    by: admin.id,
    at: count.at,
    type: 'difference',
    status: 'approved',
    notes: 'Pérdida ficticia',
    merma: {
      type: 'Cierre',
      article,
      quantity: 1,
      sourceId: count.id,
      shiftId: ids.shift,
      unitCost: 0,
      saleValue: 0,
      state: 'open',
      recoveries: [],
      history: [],
      ...data,
    },
  };
  state.requests.push(request);
  return request;
}

function appendOpening(state: State, items: Count['items'], expectedItems: Count['items']) {
  const next = {
    ...fixture().shifts[0],
    id: crypto.randomUUID(),
    requestedAt: openingAt,
    openedAt: openingAt,
  };
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'opening',
    by: cashier.id,
    shiftId: next.id,
    at: openingAt,
    notes: 'Apertura ficticia',
    items,
    expectedItems,
    differences: Object.fromEntries(Object.entries(items).map(([id, n]) => [id, n - expectedItems[id]])),
  };
  state.counts.push(count);
  state.shifts.push({
    ...next,
    openingCountId: count.id,
    blindOpening: { status: 'review', countIds: [count.id] },
  });
  return count;
}

it('E-11 atribuye vaso servido y bolsa sellada al turno anterior con la misma valoración de la vista previa', () => {
  const { state, count, cup } = scenario();
  state.settings[0].v5 = { activatedAt: closingAt };
  stock(state, cup, 10);
  stock(state, sealed, 3);
  const opening = appendOpening(state, { [cup]: 9, [sealed]: 2 }, { [cup]: 10, [sealed]: 3 });
  const preview = servedCupLoss(state, count, cup, 1, closingAt)!;
  const staged = run(
    state,
    'review_blind_opening',
    {
      shiftId: opening.shiftId,
      action: 'approve_count',
      resolution: 'previous_shortage',
      notes: 'Aprobado',
    },
    admin,
  );
  expect(staged.state.requests.some((item) => item.merma)).toBe(false);
  const applied = approveChange(staged).state;
  expect(applied.requests.find((item) => item.merma?.article === cup)?.merma).toMatchObject({
    shiftId: ids.shift,
    saleValue: 14000,
    state: 'open',
    components: preview.components,
    deductedComponents: preview.components,
    unitCost: preview.unitCost,
  });
  expect(applied.requests.find((item) => item.merma?.article === sealed)?.merma).toMatchObject({
    quantity: 1,
    saleValue: 0,
  });
  expect(stockBalances(applied)).toMatchObject({ [cup]: 9, [sealed]: 2, [liquid]: -6 });
  expect(applied.bags).toHaveLength(0);
  for (const [article, amount] of Object.entries(preview.components))
    expect(stockBalances(applied)[article]).toBeCloseTo(-amount);
});

it.each(['morning', 'global', 'tanks'])(
  'E-12 reclasifica la misma pérdida y respeta la cobertura %s',
  (reading) => {
    const { state, count, cup } = scenario();
    const original = approvedLoss(state, cup, count, { unitCost: 250 });
    const tank: NonNullable<Count['tankReadings']>[number] = {
      machineId: ids.flavor,
      flavorId: ids.flavor,
      zoneId: 'cuarto',
      liters: 2,
      ounces: 67.62,
      uncertaintyOunces: 0.5,
      marksVersion: 'prueba',
      capacityLiters: 8,
      belowMinimum: false,
    };
    const supplemental: Count = {
      ...count,
      id: crypto.randomUUID(),
      at: openingAt,
      kind: 'audit',
      items: {},
    };
    if (reading === 'morning') supplemental.morningReadings = { tanks: [tank], openBagLevels: {} };
    else {
      supplemental.items[liquid] = 2;
      supplemental.global = reading === 'global';
      supplemental.tankReadings = [tank];
      state.requests.push({
        id: crypto.randomUUID(),
        type: 'difference',
        by: admin.id,
        at: openingAt,
        notes: 'Arqueo aprobado',
        status: 'approved',
        referenceId: supplemental.id,
      });
    }
    state.counts.push(supplemental);
    const applied = run(
      state,
      'v4',
      { action: 'reconcile', kind: 'served', mermaId: original.id, notes: 'Vaso con licor' },
      admin,
    ).state;
    expect(applied.requests.filter((item) => item.merma)).toHaveLength(1);
    expect(applied.requests.find((item) => item.id === original.id)?.merma?.saleValue).toBe(14000);
    expect(applied.stock.some((item) => item.reason === 'merma_served' && item.article === liquid)).toBe(
      reading === 'morning',
    );
    expect(
      applied.stock.filter(
        (item) => item.reason === 'merma_served' && item.article === 'liquid:' + ids.plain,
      ),
    ).toHaveLength(1);
  },
);

it.each(['Daños', 'Reportadas', 'Transporte'] as const)('E-12 excluye la pérdida de origen %s', (type) => {
  const { state, count, cup } = scenario();
  const loss = approvedLoss(state, cup, count, { type });
  expect(() =>
    run(state, 'v4', { action: 'reconcile', kind: 'served', mermaId: loss.id, notes: 'Revisión' }, admin),
  ).toThrow();
});

it.each([false, true])(
  'E-13 y B-05 valoran el granizado reportado una vez (recuperable=%s)',
  (recoverable) => {
    const { state, size } = scenario();
    state.shifts[0] = fixture().shifts[0];
    const report = run(
      state,
      'report_damage',
      {
        loss: {
          kind: 'served',
          sizeId: size.id,
          flavorIds: [ids.flavor],
          quantity: 1,
          withCandy: true,
          reasonType: 'Derrame',
          from: closingAt,
          until: openingAt,
          notes: 'Se derramó',
          evidenceId: ids.photo,
        },
      },
      cashier,
    );
    const applied = run(
      report.state,
      'resolve_request',
      { requestId: report.result.referenceId, approve: true, recoverable },
      admin,
    ).state;
    const losses = applied.requests.filter((item) => item.merma);
    expect(losses.length).toBeGreaterThan(2);
    // MR-23: un granizado que se riega es un daño. Vale su costo de mercancía, sin venta perdida.
    expect(losses.reduce((sum, request) => sum + lostSaleValue(request), 0)).toBe(0);
    expect(losses.every((request) => !request.merma!.saleValue)).toBe(true);
    expect(losses.every((request) => request.merma!.state === (recoverable ? 'open' : 'lost'))).toBe(true);
    if (!recoverable) expect(losses[0].merma!.history[0].notes).toContain('Se derramó');
  },
);

it('E-13 conserva el mismo importe en la pérdida de efectivo y en su desglose al corregir el recibido', () => {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.shifts[0].base = 50000;
  const sent = run(state, 'execute_transfer', {
    shiftId: ids.shift,
    from: 'cash:' + ids.shift,
    to: ids.location,
    amount: 40000,
    notes: 'Entrega de prueba',
    evidenceId: ids.photo,
  });
  const transferId = sent.result.referenceId;
  const received = run(sent.state, 'confirm_transfer', { transferId, receivedAmount: 20000 }, admin).state;
  const loss = received.requests.find((item) => item.merma?.sourceId === transferId)!;
  expect(loss.merma?.costBreakdown?.cash.quantity).toBe(20000);

  const corrected = run(
    received,
    'confirm_transfer',
    { transferId, receivedAmount: 30000, notes: 'Reconteo físico' },
    admin,
  ).state.requests.find((item) => item.id === loss.id)!.merma;
  expect(corrected).toMatchObject({
    quantity: 10000,
    costBreakdown: { cash: { quantity: 10000, unitCost: 1, source: 'real' } },
  });
});

it.each(['posterior', 'apertura'])(
  'E-14 registra el mismo vaso residual desde %s y concilia el paquete provisional',
  (path) => {
    const prepared = scenario();
    const { state, count, size, cup, pack } = prepared;
    count.items = { [cup]: 19, [pack]: 1 };
    count.expectedItems = { [cup]: 0, [pack]: 2 };
    count.differences = { [cup]: 19, [pack]: -1 };
    const provisional = approvedLoss(state, pack, count, { unitCost: 1000 });
    let applied: State;
    if (path === 'posterior') {
      state.shifts[0].v4EmployeeAdjusted = true;
      stock(state, cup, 19);
      stock(state, pack, 1);
      const staged = run(
        state,
        'v4',
        {
          action: 'closing_postreview',
          shiftId: ids.shift,
          packageHintIds: [size.id],
          evidenceNotes: 'Se abrió un paquete y quedó un vaso faltante',
          notes: 'Verificado',
        },
        admin,
      ).state;
      const proposal = staged.shifts[0].v4Reviews!.at(-1)!;
      expect(proposal.findings).toEqual({ [cup]: -1 });
      applied = run(
        staged,
        'v4',
        {
          action: 'closing_resolve',
          shiftId: ids.shift,
          proposalId: proposal.id,
          approve: true,
          notes: 'Confirmado',
        },
        other,
      ).state;
    } else {
      stock(state, pack, 2);
      const opening = appendOpening(state, count.items, count.expectedItems);
      applied = approveChange(
        run(
          state,
          'review_blind_opening',
          {
            action: 'approve_count',
            shiftId: opening.shiftId,
            resolution: 'count_error',
            openPackageHints: [size.id],
            notes: 'Se abrió un paquete',
          },
          admin,
        ),
      ).state;
    }
    expect(applied.packages).toMatchObject([{ sizeId: size.id, shiftId: ids.shift, units: 20 }]);
    expect(applied.requests.find((item) => item.id === provisional.id)?.merma).toMatchObject({
      state: 'reconciled',
    });
    expect(applied.requests.find((item) => item.merma?.article === cup)?.merma).toMatchObject({
      quantity: 1,
      saleValue: 14000,
    });
    expect(stockBalances(applied)).toMatchObject({ [cup]: 19, [pack]: 1, [liquid]: -6 });
  },
);

it('B-06 devuelve una sola vez lo descontado, cierra y permite reabrir la pérdida del envase', () => {
  const { state, count, cup } = scenario();
  const components = { [liquid]: 6, 'supply:minichicles': 1 };
  stock(state, liquid, -6);
  stock(state, 'supply:minichicles', -1);
  const loss = approvedLoss(state, cup, count, {
    components,
    deductedComponents: components,
    saleValue: 14000,
  });
  const empty = cmd(
    'v4',
    { action: 'reconcile', kind: 'empty', mermaId: loss.id, notes: 'Envase dañado' },
    admin,
  );
  const applied = applyCommand(state, empty, admin, NOW).state;
  expect(stockBalances(applied)).toMatchObject({ [liquid]: 0, 'supply:minichicles': 0 });
  expect(applyCommand(applied, empty, admin, NOW).state.stock).toEqual(applied.stock);
  expect(applied.requests.find((row) => row.id === loss.id)?.merma).toMatchObject({
    state: 'lost',
    emptyCup: true,
    saleValue: 0,
  });
  const reopened = run(
    applied,
    'v4',
    { action: 'reconcile', kind: 'reopen', mermaId: loss.id, notes: 'Se puede reponer' },
    admin,
  ).state;
  expect(reopened.requests.find((row) => row.id === loss.id)?.merma?.state).toBe('open');
  expect(reopened.stock).toEqual(applied.stock);
});

it('B-03 actualiza solo componentes sin costo real del mes operativo e incluye pérdidas cerradas', () => {
  const { state, count, cup } = scenario();
  approvedLoss(state, cup, count, { state: 'lost', costMissing: true });
  approvedLoss(state, cup, count, {
    unitCost: 90,
    costBreakdown: { [cup]: { quantity: 1, unitCost: 90, source: 'real' } },
  });
  approvedLoss(
    state,
    cup,
    { ...count, id: crypto.randomUUID(), at: '2026-09-23T15:00:00.000Z' },
    {
      costMissing: true,
      shiftId: undefined,
      accountingAt: '2026-09-23T15:00:00.000Z',
    },
  );
  const next = structuredClone(state);
  next.shipments.push({
    id: crypto.randomUUID(),
    by: admin.id,
    from: 'Tarazá',
    at: NOW,
    supplier: 'Prueba',
    items: [{ article: cup, quantity: 10, unitCost: 170 }],
    status: 'received',
    notes: '',
  });
  revalueCurrentMonthLosses(state, next, NOW, admin.id);
  // MR-15: la de septiembre no tenía costo y lo recibe de la primera compra posterior, como estimado.
  expect(next.requests.map((request) => request.merma?.unitCost)).toEqual([170, 90, 170]);
  expect(next.requests[0].merma).toMatchObject({ state: 'lost', costMissing: false });
  expect(next.requests[0].merma?.history[0]).toMatchObject({ by: admin.id, at: NOW });
  expect(next.requests[0].merma?.costBreakdown?.[cup]).toEqual({
    quantity: 1,
    unitCost: 170,
    source: 'real',
  });
  expect(next.requests[2].merma).toMatchObject({
    costMissing: false,
    costBreakdown: { [cup]: { quantity: 1, unitCost: 170, source: 'estimated', purchaseAt: NOW } },
  });
});

function purchase(state: State, article: string, unitCost: number, at: string) {
  state.shipments.push({
    id: crypto.randomUUID(),
    by: admin.id,
    from: 'Tarazá',
    at,
    supplier: 'Prueba',
    items: [{ article, quantity: 10, unitCost }],
    status: 'received',
    notes: '',
  });
}

it('MR-15 valora con la primera compra posterior, como estimado, cuando no hay compra anterior', () => {
  const { state, cup } = scenario();
  const pack = cup.replace('cup:', 'package:');
  const units = state.settings[0].cupPackageUnits;
  expect(lossCostBreakdown(state, { [cup]: 2 }, closingAt)[cup]).toEqual({
    quantity: 2,
    unitCost: 0,
    source: 'missing',
  });
  purchase(state, pack, 10200, '2026-10-25T15:00:00.000Z');
  purchase(state, pack, 15000, '2026-10-27T15:00:00.000Z');
  // La compra que sigue a la pérdida, no la más reciente.
  expect(lossCostBreakdown(state, { [cup]: 2 }, closingAt)[cup]).toEqual({
    quantity: 2,
    unitCost: 10200 / units,
    source: 'estimated',
    purchaseAt: '2026-10-25T15:00:00.000Z',
  });
  // Con una compra anterior, manda esa y el costo es real.
  purchase(state, pack, 9000, '2026-10-20T15:00:00.000Z');
  expect(lossCostBreakdown(state, { [cup]: 2 }, closingAt)[cup]).toEqual({
    quantity: 2,
    unitCost: 9000 / units,
    source: 'real',
  });
});

it('MR-15 completa la pérdida sin costo de un mes anterior aunque la compra ya existiera', () => {
  const { state, count, cup } = scenario();
  const september = '2026-09-23T15:00:00.000Z';
  const old = { ...count, id: crypto.randomUUID(), at: september };
  // Caso real de diciembre: el vaso se perdió el 8, la compra se registró el 10 y quedó «sin costo».
  purchase(state, cup, 510, '2026-09-25T15:00:00.000Z');
  approvedLoss(state, cup, old, {
    quantity: 2,
    costMissing: true,
    shiftId: undefined,
    accountingAt: september,
    components: { [liquid]: 12 },
    unitCost: 300,
    costBreakdown: {
      [cup]: { quantity: 2, unitCost: 0, source: 'missing' },
      [liquid]: { quantity: 12, unitCost: 50, source: 'real' },
    },
  });
  // Una pérdida del mismo mes cuyo costo ya salió de una compra no se toca.
  approvedLoss(state, cup, old, {
    shiftId: undefined,
    accountingAt: september,
    unitCost: 90,
    costBreakdown: {
      [cup]: { quantity: 1, unitCost: 90, source: 'estimated', purchaseAt: '2026-09-24T15:00:00.000Z' },
    },
  });
  const next = structuredClone(state);
  purchase(next, sealed, 32000, NOW);
  revalueCurrentMonthLosses(state, next, NOW, admin.id);
  expect(next.requests[0].merma).toMatchObject({
    costMissing: false,
    unitCost: (2 * 510 + 12 * 50) / 2,
    costBreakdown: {
      [cup]: { quantity: 2, unitCost: 510, source: 'estimated', purchaseAt: '2026-09-25T15:00:00.000Z' },
      [liquid]: { quantity: 12, unitCost: 50, source: 'real' },
    },
  });
  expect(next.requests[0].merma?.history.at(-1)?.notes).toBe(
    `Costo actualizado de $600 a $1620 COP · ${cup}`,
  );
  expect(next.requests[1].merma).toMatchObject({ unitCost: 90 });
  expect(next.requests[1].merma?.history).toEqual([]);
});

it('MR-15 la compra reemplaza el costo provisional de un mes anterior y respeta el que ya salió de una compra', () => {
  const { state, count, cup } = scenario();
  const september = '2026-09-23T15:00:00.000Z';
  const old = { ...count, id: crypto.randomUUID(), at: september };
  const past = { shiftId: undefined, accountingAt: september };
  // Costo puesto a mano o de catálogo: es provisional.
  approvedLoss(state, cup, old, {
    ...past,
    unitCost: 400,
    costBreakdown: { [cup]: { quantity: 1, unitCost: 400, source: 'estimated' } },
  });
  // Costo estimado con una compra anterior: ya no cambia fuera de su mes.
  approvedLoss(state, cup, old, {
    ...past,
    unitCost: 300,
    costBreakdown: {
      [cup]: { quantity: 1, unitCost: 300, source: 'estimated', purchaseAt: '2026-09-24T15:00:00.000Z' },
    },
  });
  const next = structuredClone(state);
  purchase(next, cup, 510, NOW);
  revalueCurrentMonthLosses(state, next, NOW, admin.id);
  expect(next.requests[0].merma).toMatchObject({
    unitCost: 510,
    costBreakdown: { [cup]: { quantity: 1, unitCost: 510, source: 'estimated', purchaseAt: NOW } },
  });
  expect(next.requests[1].merma).toMatchObject({ unitCost: 300 });
  expect(next.requests[1].merma?.history).toEqual([]);
});

it('MR-15 deja «sin costo» lo que nunca se ha comprado', () => {
  const { state, count, cup } = scenario();
  approvedLoss(state, cup, count, { state: 'lost', costMissing: true });
  const next = structuredClone(state);
  purchase(next, sealed, 32000, NOW);
  revalueCurrentMonthLosses(state, next, NOW, admin.id);
  expect(next.requests[0].merma).toMatchObject({ unitCost: 0, costMissing: true });
});

it('B-09 excluye el intento reemplazado y conserva el descarte con usuario y fecha', () => {
  const { state, count, cup } = scenario();
  const loss = approvedLoss(state, cup, count);
  const next = { ...fixture().shifts[0], id: crypto.randomUUID() };
  const first = {
    ...count,
    shiftId: next.id,
    id: crypto.randomUUID(),
    at: openingAt,
    differences: { [cup]: 1 },
  };
  const second = { ...first, id: crypto.randomUUID(), differences: { [cup]: 0 } };
  state.counts.push(first, second);
  state.shifts.push({
    ...next,
    closingCountId: second.id,
    blindClosing: { status: 'matched', countIds: [first.id, second.id] },
  });
  expect(surplusChoices(state, loss)).toEqual([]);
  second.differences[cup] = 1;
  expect(surplusChoices(state, loss)).toMatchObject([{ count: { id: second.id } }]);
  const discarded = run(
    state,
    'v4',
    {
      action: 'reconcile',
      kind: 'discard_surplus',
      mermaId: loss.id,
      surplusCountId: second.id,
      notes: 'Otro vaso',
    },
    admin,
  ).state;
  const saved = structuredClone(discarded.requests.find((row) => row.id === loss.id)!);
  expect(saved.merma?.discardedSurpluses).toEqual([{ countId: second.id, at: NOW, by: admin.id }]);
  expect(surplusChoices(discarded, saved)).toEqual([]);
  expect(discarded.stock).toEqual(state.stock);
});

it('B-09 solo permite vincular el sobrante del arqueo cuando se aprueba', () => {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  const article = 'coronita';
  const shiftId = crypto.randomUUID();
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'closing',
    by: cashier.id,
    shiftId,
    at: closingAt,
    notes: 'Cierre anterior',
    items: { [article]: 4 },
  };
  state.shifts.unshift({ ...state.shifts[0], id: shiftId, closedAt: closingAt, status: 'closed' });
  state.counts.push(count);
  const loss = approvedLoss(state, article, count, { shiftId, unitCost: 200 });
  stock(state, article, 4);

  const started = run(
    state,
    'start_audit',
    { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: [article] },
    admin,
  ).state;
  const submitted = run(started, 'v4', {
    action: 'submit_audit',
    auditId: started.settings[0].auditId,
    shiftId: ids.shift,
    attempt: 1,
    items: { [article]: 5 },
  }).state;
  const requestId = submitted.requests.at(-1)!.id;
  const surplusCountId = submitted.counts.at(-1)!.id;
  const link = {
    action: 'reconcile',
    kind: 'product',
    mermaId: loss.id,
    surplusCountId,
    quantity: 1,
    notes: 'El sobrante corresponde a la pérdida',
  };

  expect(surplusChoices(submitted, loss)).toEqual([]);
  expect(() => run(submitted, 'v4', link, other)).toThrow(/sobrante disponible/);
  const rejected = run(
    submitted,
    'resolve_request',
    { requestId, approve: false, notes: 'Conteo impreciso' },
    other,
  ).state;
  expect(surplusChoices(rejected, loss)).toEqual([]);
  expect(rejected.requests.find((item) => item.id === loss.id)?.merma?.state).toBe('open');
  expect(stockBalances(rejected)[article]).toBe(4);

  const approved = run(
    submitted,
    'resolve_request',
    { requestId, approve: true, notes: 'Conteo verificado' },
    other,
  ).state;
  expect(surplusChoices(approved, loss)).toMatchObject([{ count: { id: surplusCountId } }]);
  const linked = run(approved, 'v4', link, other).state;
  expect(linked.requests.find((item) => item.id === loss.id)?.merma).toMatchObject({
    state: 'reconciled',
    recoveries: [{ amount: 200, from: surplusCountId }],
  });
  expect(stockBalances(linked)[article]).toBe(5);
  expect(linked.stock).toEqual(approved.stock);
});

it('B-03 aplica el primer costo de presentación al componente estimado o pendiente tras aprobación', () => {
  const { state, count } = scenario();
  const candy = 'supply:minichicles';
  const loss = approvedLoss(state, candy, count, { costMissing: true });
  const staged = run(
    state,
    'v4',
    {
      action: 'presentation',
      candyId: candy,
      name: 'Bolsa de prueba',
      contents: 40,
      cost: 4000,
      active: true,
    },
    admin,
  );
  expect(staged.state.requests.find((row) => row.id === loss.id)?.merma?.unitCost).toBe(0);
  const final = approveChange(staged).state.requests.find((row) => row.id === loss.id)?.merma;
  expect(final).toMatchObject({
    unitCost: 100,
    costMissing: false,
    costBreakdown: { [candy]: { quantity: 1, unitCost: 100, source: 'estimated' } },
  });
  expect(final?.history.at(-1)?.by).toBe(other.id);
});

it('B-05 conserva la decisión de recuperación por faltante entre propuesta y aprobación', () => {
  const { state, count, cup } = scenario();
  count.items = { [cup]: 4, coronita: 7 };
  count.expectedItems = { [cup]: 5, coronita: 8 };
  count.differences = { [cup]: -1, coronita: -1 };
  count.cash = count.expectedCash = 20000;
  state.shifts[0].closingReview = { status: 'pending' };
  const staged = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      items: { [cup]: 3 },
      notes: 'No es posible recuperar el envase',
      recoverable: { [cup]: false, coronita: true },
    },
    admin,
  ).state;
  const proposal = staged.shifts[0].v4Reviews!.at(-1)!;
  expect(proposal.recoverable).toEqual({ [cup]: false, coronita: true });
  const final = run(
    staged,
    'v4',
    {
      action: 'closing_resolve',
      proposalId: proposal.id,
      shiftId: ids.shift,
      approve: true,
      notes: 'Verificado',
    },
    other,
  ).state;
  expect(final.requests.find((row) => row.merma?.article === cup)?.merma).toMatchObject({
    state: 'lost',
    quantity: 2,
  });
  expect(final.requests.find((row) => row.merma?.article === 'coronita')?.merma).toMatchObject({
    state: 'open',
    quantity: 1,
  });
});

it('B-09 identifica y revierte una corrección acreditada por el arqueo sin duplicar el sobrante', () => {
  const { state, count, cup } = scenario();
  const loss = approvedLoss(state, cup, count);
  const audit = {
    ...count,
    kind: 'audit' as const,
    id: crypto.randomUUID(),
    at: NOW,
    items: { [cup]: 1 },
    differences: { [cup]: 1 },
  };
  state.counts.push(audit);
  stock(state, cup, -1, openingAt);
  const adjustment = state.stock.at(-1)!;
  adjustment.reason = 'inventory_correction';
  stock(state, cup, 1, NOW);
  Object.assign(state.stock.at(-1)!, { referenceId: audit.id, reason: 'audit_adjustment' });
  expect(surplusChoices(state, loss)[0].adjustment?.id).toBe(adjustment.id);
  const reversed = run(
    state,
    'v4',
    {
      action: 'reconcile',
      kind: 'undo_correction',
      mermaId: loss.id,
      adjustmentId: adjustment.id,
      surplusCountId: audit.id,
      notes: 'El ajuste produjo el sobrante',
    },
    admin,
  ).state;
  expect(stockBalances(reversed)).toEqual(stockBalances(state));
  expect(reversed.stock.filter((row) => row.referenceId === adjustment.id).map((row) => row.reason)).toEqual([
    'inventory_correction_undone',
    'inventory_correction_counted',
  ]);
});
