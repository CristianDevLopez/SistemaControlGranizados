import { purchasePlan } from '../src/domain/purchase-plan.ts';
import { describe, expect, it } from 'vitest';
import {
  globalArticles,
  machines,
  machineVolumeOunces,
  netBagOunces,
  packageArticle,
  reconcileSealedBags,
  setInventoryReference,
} from '../src/domain/v5-inventory.ts';
import { liquidPerformance } from '../src/domain/liquid.ts';
import { stockBalances } from '../src/domain/engine.ts';
import { admin, cashier, cmd, fixture, ids, other, run } from './support/fixture.ts';
import type { Count } from '../src/domain/types.ts';

describe('V6 inventario de líquidos y bolsas', () => {
  it('guarda niveles de bolsa y capacidad del tanque en el arqueo global', () => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    const payload = {
      action: 'global_count',
      shiftId: ids.shift,
      cash: 0,
      items: Object.fromEntries(
        globalArticles(state)
          .filter((article) => !article.id.startsWith('liquid:'))
          .map((article) => [article.id, 0]),
      ),
      machineLevels: Object.fromEntries(machines(state).map((machine) => [machine.id, 1 / 8])),
      openBagLevels: { [ids.flavor]: 0.5, [ids.plain]: 0 },
    };
    const result = run(state, 'v4', payload, cashier).state;
    const count = result.counts.at(-1)! as Count & {
      openBagLevels: Record<string, number>;
      machineCapacities: Record<string, number>;
    };
    const machine = machines(result)[0];
    expect(count.openBagLevels).toEqual({ [ids.flavor]: 0.5, [ids.plain]: 0 });
    expect(count.machineCapacities[machine.id]).toBe(12);
    expect(count.items[`liquid:${ids.flavor}`]).toBeCloseTo(
      machineVolumeOunces(machine, 1 / 8) + result.settings[0].bagOunces * 0.5,
      2,
    );
  });

  it('conserva la primera fecha de activación al cambiar la referencia', () => {
    const state = fixture();
    const first: Count = {
      id: crypto.randomUUID(),
      kind: 'audit',
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: {},
      notes: 'Primera referencia',
    };
    setInventoryReference({ state, command: cmd('v4', {}, admin), actor: admin, at: first.at }, first);
    const activation = state.settings[0].v5?.activatedAt;
    const second: Count = {
      ...first,
      id: crypto.randomUUID(),
      at: '2026-12-08T05:00:00.000Z',
      notes: 'Referencia posterior',
    };
    setInventoryReference({ state, command: cmd('v4', {}, admin), actor: admin, at: second.at }, second);
    expect(state.settings[0].v5?.activatedAt).toBe(activation);
    expect(state.settings[0].v5?.referenceCountId).toBe(second.id);
  });

  it('convierte una bolsa sellada faltante en apertura registrada en el conteo', () => {
    const state = fixture();
    state.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z', bagLossOunces: 2.9 };
    const sealed = `sealed_bag:${ids.flavor}`;
    state.counts.push({
      id: crypto.randomUUID(),
      kind: 'audit',
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: { [sealed]: 1 },
      notes: 'Conteo anterior',
    });
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'opening',
      shiftId: ids.shift,
      by: cashier.id,
      at: '2026-12-02T05:00:00.000Z',
      items: { [sealed]: 0 },
      expectedItems: { [sealed]: 1 },
      notes: 'Falta una bolsa',
    };
    const deltas = reconcileSealedBags(
      { state, command: cmd('submit_blind_count', {}, admin), actor: admin, at: count.at },
      count,
    );
    expect(deltas[sealed]).toBe(-1);
    expect(deltas[`liquid:${ids.flavor}`]).toBeCloseTo(netBagOunces(state), 6);
    expect(state.bags.at(-1)).toMatchObject({
      flavorId: ids.flavor,
      source: 'count',
      levelBefore: 'unknown',
      ounces: netBagOunces(state),
    });
  });

  it('anula la última apertura cuando sobran bolsas selladas', () => {
    const state = fixture();
    state.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z', bagLossOunces: 2.9 };
    const sealed = `sealed_bag:${ids.flavor}`;
    state.counts.push({
      id: crypto.randomUUID(),
      kind: 'audit',
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: { [sealed]: 0 },
      notes: 'Conteo anterior',
    });
    state.bags.push({
      id: crypto.randomUUID(),
      flavorId: ids.flavor,
      ounces: 100,
      openedAt: '2026-12-01T08:00:00.000Z',
      by: cashier.id,
      source: 'manual',
      levelBefore: 'below_minimum',
    });
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'opening',
      shiftId: ids.shift,
      by: cashier.id,
      at: '2026-12-02T05:00:00.000Z',
      items: { [sealed]: 1 },
      expectedItems: { [sealed]: 0 },
      notes: 'Sobra una bolsa',
    };
    const deltas = reconcileSealedBags(
      { state, command: cmd('submit_blind_count', {}, admin), actor: admin, at: count.at },
      count,
    );
    expect(state.bags[0].voidedAt).toBe(count.at);
    expect(deltas[sealed]).toBe(1);
    expect(deltas[`liquid:${ids.flavor}`]).toBe(-100);
  });

  it('mide intervalos limpios entre aperturas manuales de tanque bajo', () => {
    const state = fixture();
    state.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z', bagLossOunces: 2.9 };
    state.bags.push(
      {
        id: crypto.randomUUID(),
        flavorId: ids.flavor,
        ounces: 202,
        openedAt: '2026-12-01T08:00:00.000Z',
        by: cashier.id,
        source: 'manual',
        levelBefore: 'below_minimum',
      },
      {
        id: crypto.randomUUID(),
        flavorId: ids.flavor,
        ounces: 202,
        openedAt: '2026-12-02T08:00:00.000Z',
        by: cashier.id,
        source: 'manual',
        levelBefore: 'below_minimum',
      },
    );
    state.stock.push({
      id: crypto.randomUUID(),
      article: `liquid:${ids.flavor}`,
      quantity: -180,
      reason: 'delivery',
      referenceId: ids.shift,
      at: '2026-12-01T18:00:00.000Z',
      by: cashier.id,
      eventId: crypto.randomUUID(),
    });
    const row = liquidPerformance(state).find((item) => item.flavorId === ids.flavor)!;
    expect(row.openedBags).toBe(2);
    expect(row.sold).toBe(180);
    expect(row.cleanIntervals).toHaveLength(1);
    expect(row.cleanOuncesPerBag).toBe(180);
  });

  it('abre varios paquetes de dulce sin merma intermedia', () => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    state.settings[0].v5 = {
      activatedAt: '2026-12-01T05:00:00.000Z',
      presentations: [
        {
          id: 'cintas',
          candyId: 'supply:cintas',
          name: 'Cintas',
          contents: 25,
          cost: 2500,
          active: true,
        },
      ],
    };
    state.stock.push({
      id: crypto.randomUUID(),
      article: packageArticle('cintas'),
      quantity: 2,
      reason: 'receipt',
      referenceId: ids.shift,
      at: '2026-12-01T06:00:00.000Z',
      by: admin.id,
      eventId: crypto.randomUUID(),
    });
    const opened = run(
      state,
      'v4',
      { action: 'open_candy', presentationId: 'cintas', shiftId: ids.shift, count: 2 },
      admin,
    ).state;
    expect(stockBalances(opened)[packageArticle('cintas')]).toBe(0);
    expect(stockBalances(opened)['supply:cintas']).toBe(50);
    expect(opened.bags.filter((bag) => bag.candyLot).length).toBe(2);
    expect(opened.requests.filter((request) => request.merma?.type === 'Dulces')).toHaveLength(0);
  });

  it('crea un solo aviso persistente por sabor y tipo, y permite resolverlo', () => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    state.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z' };
    state.counts.push({
      id: 'global-cycle',
      kind: 'audit',
      global: true,
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: {},
      notes: 'Referencia',
    });
    state.stock.push({
      id: crypto.randomUUID(),
      article: `liquid:${ids.flavor}`,
      quantity: -50,
      reason: 'delivery',
      referenceId: ids.shift,
      at: '2026-12-02T05:00:00.000Z',
      by: cashier.id,
      eventId: crypto.randomUUID(),
    });
    let result = run(state, 'v4', { action: 'test_notice' }, admin).state;
    expect(
      result.requests.filter((request) => request.liquidAlert?.kind === 'unregistered_bag'),
    ).toHaveLength(1);
    result = run(result, 'v4', { action: 'test_notice' }, admin).state;
    expect(
      result.requests.filter((request) => request.liquidAlert?.kind === 'unregistered_bag'),
    ).toHaveLength(1);
    const request = result.requests.find((item) => item.liquidAlert?.kind === 'unregistered_bag')!;
    result = run(
      result,
      'v4',
      { action: 'resolve_liquid_alert', requestId: request.id, notes: 'Revisado' },
      other,
    ).state;
    expect(result.requests.find((item) => item.id === request.id)?.status).toBe('approved');
  });

  it('dispara contenido imposible con deduplicación por ciclo, y ya no la apertura temprana (E1-05)', () => {
    const impossible = fixture();
    impossible.settings[0].v4Enabled = true;
    impossible.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z' };
    impossible.counts.push({
      id: 'global-cycle',
      kind: 'audit',
      global: true,
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: {},
      notes: 'Referencia',
    });
    impossible.stock.push({
      id: crypto.randomUUID(),
      article: `liquid:${ids.flavor}`,
      quantity: 500,
      reason: 'open_bag',
      referenceId: ids.shift,
      at: '2026-12-02T05:00:00.000Z',
      by: cashier.id,
      eventId: crypto.randomUUID(),
    });
    const impossibleResult = run(impossible, 'v4', { action: 'test_notice' }, admin).state;
    expect(
      impossibleResult.requests.some((request) => request.liquidAlert?.kind === 'impossible_content'),
    ).toBe(true);

    const early = fixture();
    early.settings[0].v4Enabled = true;
    early.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z' };
    early.counts.push({
      id: 'global-cycle',
      kind: 'audit',
      global: true,
      by: admin.id,
      at: '2026-12-01T05:00:00.000Z',
      items: {},
      notes: 'Referencia',
    });
    early.stock.push({
      id: crypto.randomUUID(),
      article: `liquid:${ids.flavor}`,
      quantity: 200,
      reason: 'open_bag',
      referenceId: ids.shift,
      at: '2026-12-02T05:00:00.000Z',
      by: cashier.id,
      eventId: crypto.randomUUID(),
    });
    const earlyResult = run(
      early,
      'open_bag',
      {
        action: 'open_bag',
        schemaVersion: 6,
        flavorId: ids.flavor,
        levelBefore: 'below_minimum',
        shiftId: ids.shift,
      },
      admin,
    ).state;
    // E1-05: el aviso "Falta líquido al abrir bolsa" ya no se crea.
    expect(earlyResult.requests.some((request) => request.liquidAlert?.kind === 'early_bag')).toBe(false);
  });

  it('incluye líquidos, vasos, paquetes e insumos en el pedido sugerido sin contar aperturas de bolsa como consumo', () => {
    const state = fixture();
    state.settings[0].v4Enabled = true;
    state.settings[0].v4 = {
      candies: [{ id: 'supply:cintas', name: 'Cintas', unit: 'unidades', perBag: 25, cost: 100 }],
    };
    state.settings[0].v5 = {
      activatedAt: '2026-12-01T05:00:00.000Z',
      presentations: [
        { id: 'cintas', candyId: 'supply:cintas', name: 'Cintas', contents: 25, cost: 100, active: true },
      ],
      supplyCatalog: [
        { id: 'supply:servilletas', name: 'Servilletas', contents: 100, cost: 100, active: true },
      ],
    };
    state.stock.push(
      ...(
        [
          ['liquid:' + ids.flavor, -100, 'delivery'],
          ['cup:' + state.sizes[0].id, -10, 'delivery'],
          ['candy_pack:cintas', -2, 'open_candy'],
          ['supply:servilletas', -3, 'open_supply'],
          ['liquid:' + ids.flavor, 202, 'open_bag'],
        ] as [string, number, string][]
      ).map(([article, quantity, reason], index) => ({
        id: crypto.randomUUID(),
        article,
        quantity: Number(quantity),
        reason,
        referenceId: ids.shift,
        at: `2026-12-0${index + 2}T05:00:00.000Z`,
        by: cashier.id,
        eventId: crypto.randomUUID(),
      })),
    );
    const rows = purchasePlan(state, '2026-12-10T05:00:00.000Z').rows;
    expect(rows.some((row) => row.id === `sealed_bag:${ids.flavor}` && row.demand === 0)).toBe(true);
    expect(rows.some((row) => row.id.startsWith('package:'))).toBe(true);
    expect(rows.some((row) => row.id === 'candy_pack:cintas')).toBe(true);
    expect(rows.some((row) => row.id === 'supply:servilletas')).toBe(true);
  });
});
