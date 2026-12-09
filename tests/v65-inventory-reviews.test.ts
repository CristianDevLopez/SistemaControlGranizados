import { expect, it } from 'vitest';
import { cupPackageHints } from '../src/domain/closing-hints.ts';
import { stockBalances } from '../src/domain/engine.ts';
import { tankReadingHistory } from '../src/domain/tank-reading-history.ts';
import { captureMorningReadings } from '../src/domain/v5-inventory.ts';
import type { Count, State } from '../src/domain/types.ts';
import { admin, approveChange, cashier, fixture, ids, NOW, other, run } from './support/fixture.ts';

const measuredAt = '2026-10-23T15:00:00.000Z';
const alertAt = '2026-10-23T14:30:00.000Z';
const liquid = 'liquid:' + ids.flavor;
const sealed = 'sealed_bag:' + ids.flavor;
const levels = { machineLevels: { [ids.flavor]: 0.25 }, openBagLevels: { [ids.flavor]: 0 } };

function inventoryAlert() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  const requestId = crypto.randomUUID();
  state.requests.push({
    id: requestId,
    by: 'system',
    type: 'difference',
    status: 'pending',
    at: alertAt,
    notes: 'Se vendió más líquido del que había',
    liquidAlert: {
      flavorId: ids.flavor,
      kind: 'unregistered_bag',
      cycleId: 'activation',
      estimatedOunces: -60,
    },
  });
  for (const [article, quantity] of [
    [liquid, -60],
    [sealed, 3],
  ] as const)
    state.stock.push({
      id: crypto.randomUUID(),
      article,
      quantity,
      at: alertAt,
      by: admin.id,
      eventId: crypto.randomUUID(),
      reason: 'initial',
      referenceId: requestId,
    });
  return { state, requestId };
}

it('aplica una lectura de la mañana posterior al aviso y conserva autor, margen y ajuste', () => {
  const { state, requestId } = inventoryAlert();
  const id = crypto.randomUUID();
  const morningLevels = { ...levels, machineLevels: { [ids.flavor]: 0.125 } };
  state.counts.push({
    id,
    at: measuredAt,
    by: cashier.id,
    shiftId: ids.shift,
    kind: 'opening',
    items: {},
    notes: '',
    morningReadings: captureMorningReadings(state, morningLevels),
  });
  const payload = { action: 'liquid_alert_reading', requestId, morningCountId: id };
  expect(() => run(state, 'v4', payload, cashier)).toThrow();
  const next = run(state, 'v4', payload, admin).state;
  const expected = next.counts[0].morningReadings!.tanks[0].ounces;
  expect(stockBalances(next)[liquid]).toBeCloseTo(expected, 2);
  expect(stockBalances(next)[sealed]).toBe(3);
  expect(next.requests[0]).toMatchObject({
    status: 'approved',
    reviewedBy: admin.id,
    reviewedAt: NOW,
    liquidAlert: { reading: { morningCountId: id, expectedOunces: -60 } },
  });
  expect(tankReadingHistory(next).map((row) => row.source)).toContain('Aviso de líquido');
  expect(next.stock.filter((item) => item.reason === 'liquid_reading_adjustment')).toHaveLength(1);
  expect(() => run(next, 'v4', payload, admin)).toThrow();
});

it('exige contar bolsas si la lectura supera el umbral y registra la apertura una sola vez', () => {
  const { state, requestId } = inventoryAlert();
  const payload = { action: 'liquid_alert_reading', requestId, reading: levels };
  expect(() => run(state, 'v4', payload, admin)).toThrow(/Bolsas selladas/);
  const next = run(state, 'v4', { ...payload, sealedCount: 2 }, admin).state;
  expect(next.bags).toMatchObject([{ shiftId: ids.shift, flavorId: ids.flavor, openedAt: alertAt }]);
  expect(stockBalances(next)[sealed]).toBe(2);
  expect(stockBalances(next)[liquid]).toBeCloseTo(101.44, 2);
  expect(next.requests[0].liquidAlert?.reading).toMatchObject({ sealedExpected: 3, sealedCounted: 2 });
});

function cupCount(state: State, loose: number, packs: number, expectedCups = 0): Count {
  const size = state.sizes.find((item) => item.ounces === 12)!;
  return {
    id: crypto.randomUUID(),
    kind: 'closing',
    by: cashier.id,
    at: NOW,
    shiftId: ids.shift,
    items: {},
    notes: '',
    differences: { ['cup:' + size.id]: loose, ['package:' + size.id]: packs },
    expectedItems: { ['cup:' + size.id]: expectedCups },
  };
}

it('sugiere un paquete con +19 vasos o saldo negativo, y respeta el margen ante +16', () => {
  const state = fixture();
  state.settings[0].cupPackageUnits = 20;
  expect(cupPackageHints(state, cupCount(state, 19, -1))).toMatchObject([{ packages: 1, residualCups: -1 }]);
  expect(cupPackageHints(state, cupCount(state, 16, -1))).toEqual([]);
  expect(cupPackageHints(state, cupCount(state, 2, 0, -2))).toMatchObject([{ packages: 1 }]);
});

it('la pista de apertura registra el paquete al turno anterior y aplica el saldo físico una sola vez', () => {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].cupPackageUnits = 20;
  const size = state.sizes.find((item) => item.ounces === 12)!;
  const cup = 'cup:' + size.id;
  const pack = 'package:' + size.id;
  const prior = { ...state.shifts[0], id: crypto.randomUUID(), status: 'closed' as const, closedAt: alertAt };
  state.shifts.unshift(prior);
  state.shifts[1].requestedAt = measuredAt;
  const count: Count = {
    ...cupCount(state, 20, -1),
    kind: 'opening',
    items: { [cup]: 20, [pack]: 3 },
    expectedItems: { [cup]: 0, [pack]: 4 },
    cash: 20000,
    expectedCash: 20000,
  };
  state.counts.push(count);
  state.shifts[1].blindOpening = { status: 'review', countIds: [count.id] };
  state.shifts[1].openingCountId = count.id;
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    at: alertAt,
    by: admin.id,
    article: pack,
    quantity: 4,
    reason: 'initial',
    referenceId: prior.id,
  });
  const proposal = run(
    state,
    'review_blind_opening',
    {
      shiftId: ids.shift,
      action: 'approve_count',
      resolution: 'count_error',
      notes: 'Paquete abierto antes de terminar el turno anterior',
      openPackageHints: [size.id],
    },
    admin,
  );
  expect(proposal.state.packages).toHaveLength(0);
  const applied = approveChange(proposal).state;
  expect(applied.packages).toMatchObject([{ shiftId: prior.id, openedAt: alertAt, sizeId: size.id }]);
  expect(stockBalances(applied)).toMatchObject({ [cup]: 20, [pack]: 3 });
});

it.each([false, true])(
  'agrupa la apertura y el vaso perdido en una sola aprobación (cierre aprobado=%s)',
  (approved) => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    state.settings[0].cupPackageUnits = 20;
    const size = state.sizes.find((item) => item.ounces === 12)!;
    const cup = 'cup:' + size.id;
    const pack = 'package:' + size.id;
    const shift = state.shifts[0];
    const count = cupCount(state, 19, -1);
    count.at = measuredAt;
    count.items = { [cup]: 19, [pack]: 1 };
    count.expectedItems = { [cup]: 0, [pack]: 2 };
    count.expectedCash = count.cash = 20000;
    state.counts.push(count);
    Object.assign(shift, {
      status: 'closed',
      closedAt: measuredAt,
      closingCountId: count.id,
      closingReview: { status: approved ? 'approved' : 'pending', countId: count.id },
    });
    const nextCountId = crypto.randomUUID();
    state.counts.push({
      id: nextCountId,
      by: other.id,
      at: '2026-10-23T15:30:00.000Z',
      shiftId: shift.id,
      kind: 'audit',
      notes: 'Se contaron los vasos',
      items: { [cup]: 19 },
    });
    state.requests.push({
      id: crypto.randomUUID(),
      type: 'difference',
      status: 'approved',
      by: other.id,
      referenceId: nextCountId,
      at: NOW,
      notes: 'Arqueo verificado',
    });
    const staged = run(
      state,
      'v4',
      {
        action: approved ? 'closing_postreview' : 'closing_proposal',
        turnCorrection: true,
        shiftId: shift.id,
        entries: [
          { kind: 'opening_add', article: pack, quantity: 1 },
          { kind: 'shortage', article: cup, quantity: 1, recoverable: 'no' },
        ],
        notes: 'Se abrió un paquete y faltó un vaso servido',
      },
      admin,
    ).state;
    expect(staged.packages).toHaveLength(0);
    const proposal = staged.shifts[0].v4Reviews!.at(-1)!;
    expect(proposal.turnCorrection?.inventory).toContainEqual(
      expect.objectContaining({ article: cup, covered: true }),
    );
    expect(proposal.turnCorrection?.losses).toContainEqual(
      expect.objectContaining({ article: cup, saleValue: size.alcoholPrice, closed: true }),
    );
    const resolution = {
      action: 'closing_resolve',
      shiftId: shift.id,
      proposalId: proposal.id,
      approve: true,
      notes: 'Lo verifiqué',
    };
    expect(() => run(staged, 'v4', resolution, admin)).toThrow(/Otro administrador/);
    const next = run(staged, 'v4', resolution, other).state;
    expect(next.packages).toMatchObject([{ shiftId: shift.id, sizeId: size.id, openedAt: measuredAt }]);
    expect(next.requests.find((item) => item.merma?.article === cup)?.merma).toMatchObject({
      quantity: 1,
      saleValue: size.alcoholPrice,
      state: 'lost',
    });
    expect(stockBalances(next)[cup]).toBe(stockBalances(state)[cup] ?? 0);
    expect(next.shifts[0].v4Reviews).toHaveLength(1);
    expect(next.shifts[0].closingReview?.status).toBe('approved');
  },
);
