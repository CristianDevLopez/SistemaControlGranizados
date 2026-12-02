import { expect, test } from 'vitest';
import { fixture, run, admin, other, cashier, ids, cmd } from './support/fixture.ts';
import { stockBalances, applyCommand, redactState } from '../src/domain/engine.ts';
import { reconcileSealedBags } from '../src/domain/v5-inventory.ts';
import type { Count } from '../src/domain/types.ts';
for (const closed of [false, true])
  test(`aprobación tardía conserva ventas, cerrado=${closed}`, () => {
    const s = fixture();
    s.settings[0].v4Enabled = true;
    const article = 'cup:' + s.sizes[0].id;
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'opening',
      shiftId: ids.shift,
      by: cashier.id,
      at: '2026-12-01T12:00:00Z',
      items: { [article]: 9 },
      expectedItems: { [article]: 10 },
      notes: 'Conteo',
    };
    s.counts.push(count);
    s.shifts[0].openingCountId = count.id;
    s.shifts[0].blindOpening = { status: 'authorized', countIds: [count.id] };
    if (closed) s.shifts[0].status = 'closed';
    s.stock = [
      {
        id: crypto.randomUUID(),
        eventId: crypto.randomUUID(),
        referenceId: count.id,
        by: cashier.id,
        article,
        quantity: 10,
        reason: 'initial',
        at: '2026-12-01T11:00:00Z',
      },
      {
        id: crypto.randomUUID(),
        eventId: crypto.randomUUID(),
        referenceId: count.id,
        by: cashier.id,
        article,
        quantity: -5,
        reason: 'delivery',
        at: '2026-12-01T13:00:00Z',
      },
    ];
    const proposal = applyCommand(
      s,
      cmd(
        'review_blind_opening',
        { shiftId: ids.shift, action: 'approve_count', resolution: 'previous_shortage', notes: 'Verificado' },
        admin,
        { at: '2026-12-01T14:00:00Z' },
      ),
      admin,
      '2026-12-01T14:00:00Z',
    );
    expect(stockBalances(proposal.state)[article]).toBe(5);
    const applied = applyCommand(
      proposal.state,
      cmd('resolve_change', { requestId: proposal.result.referenceId, approve: true }, other, {
        at: '2026-12-01T15:00:00Z',
      }),
      other,
      '2026-12-01T15:00:00Z',
    );
    expect(stockBalances(applied.state)[article]).toBe(4);
  });
test('el primer intento no recorta la ventana de bolsas del segundo', () => {
  const s = fixture();
  s.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00Z' };
  const article = 'sealed_bag:' + ids.flavor;
  const first: Count = {
    id: crypto.randomUUID(),
    kind: 'opening',
    shiftId: ids.shift,
    by: cashier.id,
    at: '2026-12-02T12:00:00Z',
    items: { [article]: 1 },
    expectedItems: { [article]: 0 },
    notes: '',
  };
  const second = { ...first, id: crypto.randomUUID(), at: '2026-12-02T12:05:00Z' };
  s.counts.push({ ...first, id: crypto.randomUUID(), at: '2026-12-01T06:00:00Z' }, first, second);
  s.shifts[0].blindOpening = { status: 'review', countIds: [first.id, second.id] };
  s.bags.push({
    id: crypto.randomUUID(),
    by: cashier.id,
    flavorId: ids.flavor,
    openedAt: '2026-12-01T08:00:00Z',
    ounces: 199.98,
  });
  const delta = reconcileSealedBags(
    { state: s, actor: admin, command: cmd('submit_blind_count', {}, admin), at: second.at },
    second,
  );
  expect(delta[article]).toBe(1);
  expect(delta['liquid:' + ids.flavor]).toBe(-199.98);
});

test('proyección del cajero elimina avisos históricos y valores esperados de líquido', () => {
  const s = fixture(),
    id = crypto.randomUUID(),
    article = 'liquid:' + ids.flavor;
  s.requests.push({
    id,
    type: 'difference',
    by: cashier.id,
    at: '2026-12-01T12:00:00Z',
    status: 'pending',
    notes: 'Esperadas 100 oz',
    liquidAlert: { kind: 'early_bag', flavorId: ids.flavor, cycleId: 'activation', estimatedOunces: 100 },
  });
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'opening',
    shiftId: ids.shift,
    by: cashier.id,
    at: '2026-12-01T12:00:00Z',
    items: { [article]: 30 },
    expectedItems: { [article]: 100 },
    differences: { [article]: -70 },
    notes: '',
  };
  s.counts.push(count);
  s.shifts[0].blindOpening = { status: 'authorized', countIds: [count.id] };
  const safe = redactState(s, cashier);
  expect(safe.ownRequests?.some((r) => r.id === id)).toBe(false);
  expect(safe.requests.some((r) => r.id === id)).toBe(false);
  expect(safe.counts.find((c) => c.id === count.id)?.expectedItems?.[article]).toBeUndefined();
  expect(safe.counts.find((c) => c.id === count.id)?.differences?.[article]).toBeUndefined();
});
