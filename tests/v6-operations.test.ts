import { expect, it } from 'vitest';
import { fixture, run, cashier, admin, other, ids, NOW, chooseReference } from './support/fixture.ts';
import { stockBalances, visibleClosingArticles, redactState } from '../src/domain/engine.ts';

it('permite solicitudes simultáneas y rechaza las demás al autorizar una', () => {
  let s = fixture();
  s.shifts = [];
  s = run(s, 'request_shift', {}, cashier).state;
  const second = { ...cashier, id: ids.third, deviceId: ids.remote };
  s = run(s, 'request_shift', {}, second).state;
  expect(s.shifts.map((x) => x.status)).toEqual(['requested', 'requested']);
  s = run(s, 'authorize_shift', { shiftId: s.shifts[1].id, base: 0 }, admin).state;
  expect(s.shifts.map((x) => x.status)).toEqual(['rejected', 'open']);
  expect(s.shifts[0].rejectionNotes).toMatch(/otra solicitud/);
});
it('valida el nivel de apertura nuevo y conserva comandos anteriores', () => {
  const s = fixture();
  expect(() => run(s, 'open_bag', { flavorId: ids.flavor, schemaVersion: 6 })).toThrow(/tanque/);
  const next = run(s, 'open_bag', {
    flavorId: ids.flavor,
    schemaVersion: 6,
    levelBefore: 'below_minimum',
  }).state;
  expect(next.bags.at(-1)).toMatchObject({ source: 'manual', levelBefore: 'below_minimum' });
  expect(run(s, 'open_bag', { flavorId: ids.flavor }).state.bags.at(-1)?.levelBefore).toBe('unknown');
});
it('reclasifica con aprobación independiente sin repetir el importe', () => {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  s.expenses.push({
    id: ids.photo,
    by: cashier.id,
    at: NOW,
    category: 'Otros',
    amount: 380000,
    source: 'personal',
    supplier: 'Proveedor',
    notes: 'Original',
    status: 'approved',
  });
  const proposed = run(
    s,
    'v4',
    {
      action: 'reclassify_expense',
      expenseId: ids.photo,
      category: 'Comisión de compra',
      notes: 'Corrección comprobada',
    },
    admin,
  );
  expect(proposed.result.approvalPending).toBe(true);
  expect(proposed.state.expenses[0].category).toBe('Otros');
  expect(() =>
    run(proposed.state, 'resolve_change', { requestId: proposed.result.referenceId, approve: true }, admin),
  ).toThrow();
  s = run(
    proposed.state,
    'resolve_change',
    { requestId: proposed.result.referenceId, approve: true },
    other,
  ).state;
  expect(s.expenses).toHaveLength(1);
  expect(s.expenses[0]).toMatchObject({ category: 'Comisión de compra', amount: 380000 });
});
it('mantiene ocultos los agregados de efectivo y visibles las transferencias', () => {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  const view = redactState(s, cashier);
  expect(view.ownTurnSummary?.[0]?.expectedCash).toBeUndefined();
  expect(view.ownTurnSummary?.[0]?.payments.some((p) => p.name === 'Efectivo')).toBe(false);
});

it('la tabla de recetas aplica todos sus valores solo al aprobarla otro administrador', () => {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  const small = s.sizes[0].id;
  const proposed = run(
    s,
    'v4',
    {
      action: 'recipe_matrix',
      rows: [
        { sizeId: small, recipe: { 'supply:minichicles': 2, 'supply:cintas': 1 } },
        { additionId: 'cintas', recipe: { 'supply:cintas': 2 } },
      ],
    },
    admin,
  );
  expect(proposed.result.approvalPending).toBe(true);
  expect(proposed.state.settings[0].v4?.recipes).toBeUndefined();
  s = run(
    proposed.state,
    'resolve_change',
    { requestId: proposed.result.referenceId, approve: true },
    other,
  ).state;
  expect(s.settings[0].v4?.recipes?.[small]['supply:minichicles']).toBe(2);
  expect(s.settings[0].v4?.additionRecipes?.cintas['supply:cintas']).toBe(2);
  expect(new Set(s.parameters.map((p) => p.id)).size).toBe(s.parameters.length);
});

it('la nueva referencia incorpora la corrección de bolsas una sola vez y conserva ventas posteriores', () => {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  s.settings[0].v5 = { activatedAt: '2026-10-22T10:00:00.000Z' };
  const at = '2026-10-23T15:00:00.000Z',
    countId = crypto.randomUUID(),
    requestId = crypto.randomUUID(),
    sealed = 'sealed_bag:' + ids.flavor,
    liquid = 'liquid:' + ids.flavor;
  s.stock = [
    {
      id: crypto.randomUUID(),
      article: sealed,
      quantity: 2,
      reason: 'initial',
      referenceId: ids.shift,
      at: '2026-10-23T14:00:00.000Z',
      by: admin.id,
      eventId: crypto.randomUUID(),
    },
    {
      id: crypto.randomUUID(),
      article: liquid,
      quantity: 50,
      reason: 'initial',
      referenceId: ids.shift,
      at: '2026-10-23T14:00:00.000Z',
      by: admin.id,
      eventId: crypto.randomUUID(),
    },
    {
      id: crypto.randomUUID(),
      article: liquid,
      quantity: -20,
      reason: 'delivery',
      referenceId: ids.shift,
      at: '2026-10-23T15:30:00.000Z',
      by: cashier.id,
      eventId: crypto.randomUUID(),
    },
  ];
  s.counts = [
    {
      id: countId,
      kind: 'audit',
      global: true,
      by: cashier.id,
      at,
      shiftId: ids.shift,
      cash: 20000,
      items: { [sealed]: 1, [liquid]: 100 },
      expectedItems: { [sealed]: 2, [liquid]: 50 },
      differences: { [sealed]: -1, [liquid]: 50 },
      notes: 'Conteo original',
    },
  ];
  const original = structuredClone(s.counts[0]);
  s.requests = [
    {
      id: requestId,
      type: 'difference',
      by: cashier.id,
      at,
      status: 'pending',
      referenceId: countId,
      notes: 'Arqueo global por aprobar',
    },
  ];
  s = run(
    s,
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Físico verificado' },
    admin,
  ).state;
  s = chooseReference(s, countId);
  expect(stockBalances(s)[sealed]).toBe(1);
  expect(stockBalances(s)[liquid]).toBe(80);
  expect(s.counts.find((c) => c.id === countId)).toEqual(original);
  expect(s.bags.filter((b) => b.source === 'count')).toHaveLength(1);
});
