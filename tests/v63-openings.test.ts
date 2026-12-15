import { purchasePlan } from '../src/domain/purchase-plan.ts';
import { inventoryForecast } from '../src/domain/candy-forecast.ts';
import { describe, it, expect } from 'vitest';
import { applyCommand, stockBalances, shiftCountArticles } from '../src/domain/engine.ts';
import {
  openingBlock,
  countExpectedAfterVoids,
  effectiveOpeningMovements,
} from '../src/domain/opening-void.ts';
import { reconcileSealedBags, presentations } from '../src/domain/v5-inventory.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import { liquidPerformance } from '../src/domain/liquid.ts';
import { liquidAlertOpeningIds } from '../src/domain/liquid-alerts.ts';
import { admin, other, cashier, support, cmd, fixture, ids } from './support/fixture.ts';
import type { State, Actor, Count, CommandType } from '../src/domain/types.ts';
const at = '2026-12-01T22:46:00.000Z',
  earlier = '2026-12-01T22:28:00.000Z';
function active() {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  s.settings[0].bagOunces = 202.88;
  s.settings[0].v5 = { activatedAt: earlier, bagLossOunces: 2.9 };
  s.shifts[0].openedAt = earlier;
  s.shifts[0].requestedAt = earlier;
  for (const [article, quantity] of Object.entries({
    ['sealed_bag:' + ids.flavor]: 15,
    ['liquid:' + ids.flavor]: 270.51,
    ['package:' + s.sizes[0].id]: 10,
  }))
    s.stock.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      by: admin.id,
      at: earlier,
      article,
      quantity,
      reason: 'initial',
      referenceId: ids.shift,
    });
  return s;
}
const execute = (
  s: State,
  type: CommandType,
  p: Record<string, unknown>,
  actor: Actor = cashier,
  time = at,
) => applyCommand(s, cmd(type, p, actor, { at: time, configVersion: s.settings[0].version }), actor, time);
const open = (s: State, actor = cashier, time = at) =>
  execute(
    s,
    'open_bag',
    { flavorId: ids.flavor, levelBefore: 'below_minimum', schemaVersion: 6 },
    actor,
    time,
  );
const request = (s: State, id: string, kind = 'bag', actor = cashier) =>
  execute(
    s,
    'v4',
    { action: 'request_opening_void', openingId: id, kind, reason: 'Se tocó sin querer' },
    actor,
    '2026-12-01T22:47:00.000Z',
  );
const review = (s: State, id: string, approve = true, actor = other) =>
  execute(
    s,
    'v4',
    { action: 'review_opening_void', requestId: id, approve },
    actor,
    '2026-12-01T22:50:00.000Z',
  );

describe('V63 anulaciones de aperturas', () => {
  it('la reconciliación sin solicitud no cierra avisos ajenos sin referencia', () => {
    const opened = open(active()),
      s = opened.state,
      notice = {
        id: crypto.randomUUID(),
        channel: 'mermas' as const,
        text: 'Aviso ajeno',
        at,
        status: 'pending' as const,
        attempts: 0,
      };
    s.notifications.push(notice);
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'opening',
      by: cashier.id,
      at: '2026-12-01T22:51:00.000Z',
      items: { ['sealed_bag:' + ids.flavor]: 15 },
      expectedItems: { ['sealed_bag:' + ids.flavor]: 14 },
      notes: '',
    };
    reconcileSealedBags(
      { state: s, command: cmd('v4', {}, other), actor: other, at: '2026-12-01T22:52:00.000Z' },
      count,
    );
    expect(s.notifications.find((n) => n.id === notice.id)).not.toHaveProperty('resolved');
  });
  it('vincula avisos antiguos por su evento aunque el reloj del equipo y la recepción difieran', () => {
    const s = active(),
      command = cmd(
        'open_bag',
        { flavorId: ids.flavor, levelBefore: 'below_minimum', schemaVersion: 6 },
        cashier,
        { at },
      );
    const opened = applyCommand(s, command, cashier, '2026-12-01T22:46:06.000Z');
    delete opened.state.bags[0].openingEffect;
    for (const alert of opened.state.requests.filter((r) => r.liquidAlert)) {
      delete alert.liquidAlert!.openingIds;
      expect(liquidAlertOpeningIds(opened.state, alert)).toEqual([opened.result.referenceId]);
    }
    const requested = request(opened.state, opened.result.referenceId!),
      done = review(requested.state, requested.result.referenceId!).state;
    expect(done.requests.filter((r) => r.liquidAlert).every((r) => r.status === 'approved')).toBe(true);
  });
  it('conserva una apertura válida posterior y recalcula sus propios avisos', () => {
    const first = open(active()),
      second = open(first.state, cashier, '2026-12-01T22:48:00.000Z');
    const requested = request(second.state, first.result.referenceId!),
      done = review(requested.state, requested.result.referenceId!).state;
    expect(done.bags.find((b) => b.id === second.result.referenceId)?.voidedAt).toBeUndefined();
    const pending = done.requests.filter((r) => r.liquidAlert && r.status === 'pending');
    // E1-05: ya no se crea "Falta líquido al abrir bolsa" (early_bag).
    expect(pending.map((r) => r.liquidAlert!.kind).sort()).toEqual(['impossible_content']);
    expect(pending.every((r) => r.liquidAlert!.openingIds?.includes(second.result.referenceId!))).toBe(true);
  });
  it('restaura Santorini, la bolsa anterior, el rendimiento y los avisos sin alterar originales', () => {
    let s = active();
    const previous = crypto.randomUUID();
    s.bags.push({
      id: previous,
      flavorId: ids.flavor,
      ounces: 199.98,
      openedAt: '2026-12-01T22:00:00.000Z',
      by: cashier.id,
      shiftId: ids.shift,
    });
    const baseline = stockBalances(s),
      opened = open(s);
    s = opened.state;
    expect(stockBalances(s)['sealed_bag:' + ids.flavor]).toBe(14);
    expect(stockBalances(s)['liquid:' + ids.flavor]).toBeCloseTo(470.49, 6);
    // E1-05: solo "Contenido imposible"; ya no se crea "Falta líquido al abrir bolsa".
    expect(s.requests.filter((r) => r.liquidAlert)).toHaveLength(1);
    const originals = structuredClone(s.stock),
      requested = request(s, opened.result.referenceId!);
    s = requested.state;
    expect(stockBalances(s)).toEqual(stockBalances(opened.state));
    expect(s.notifications.find((n) => n.type === 'opening_void_requested')?.text).not.toContain(
      cashier.name,
    );
    const done = review(s, requested.result.referenceId!);
    s = done.state;
    expect(stockBalances(s)).toEqual(baseline);
    expect(inventoryForecast(s, '2026-12-02T22:28:00.000Z').every((row) => row.days === null)).toBe(true);
    expect(s.stock.slice(0, originals.length)).toEqual(originals);
    expect(s.bags.find((b) => b.id === previous)?.exhaustedAt).toBeUndefined();
    expect(s.bags.find((b) => b.id === opened.result.referenceId)?.openingVoid).toMatchObject({
      requestedBy: cashier.id,
      approvedBy: other.id,
      effectiveAt: at,
    });
    expect(
      s.requests
        .filter((r) => r.liquidAlert)
        .every((r) => r.status === 'approved' && r.resolutionNotes === 'Se anuló la apertura que lo causó'),
    ).toBe(true);
    expect(liquidPerformance(s).find((r) => r.flavorId === ids.flavor)?.openedBags).toBe(0);
    expect(
      purchasePlan(s, '2026-12-02T22:28:00.000Z').rows.find((r) => r.id === 'sealed_bag:' + ids.flavor)
        ?.demand,
    ).toBe(0);
  });
  it('rechaza solicitudes duplicadas, motivos incompletos y revisiones propias u offline', () => {
    const opened = open(active()),
      id = opened.result.referenceId!;
    expect(() =>
      execute(opened.state, 'v4', {
        action: 'request_opening_void',
        kind: 'bag',
        openingId: id,
        reason: 'Otro',
      }),
    ).toThrow(/motivo/);
    const requested = request(opened.state, id, 'bag', admin);
    expect(() => request(requested.state, id)).toThrow(/pendiente/);
    expect(() => review(requested.state, requested.result.referenceId!, true, admin)).toThrow(
      /Otro administrador/,
    );
    expect(() => review(requested.state, requested.result.referenceId!, false, admin)).toThrow(
      /Otro administrador/,
    );
    expect(() =>
      review(requested.state, requested.result.referenceId!, true, { ...other, online: false }),
    ).toThrow(/conexión/);
    expect(stockBalances(review(requested.state, requested.result.referenceId!, false).state)).toEqual(
      stockBalances(opened.state),
    );
  });
  it('solo el cajero del turno abierto puede solicitarlo, y puede hacerlo offline desde su proyección', () => {
    const opened = open(active()),
      id = opened.result.referenceId!;
    expect(() => request(opened.state, id, 'bag', support)).toThrow(/turno abierto/);
    const closed = structuredClone(opened.state);
    closed.shifts[0].status = 'closed';
    expect(() => request(closed, id)).toThrow(/Turno cerrado/);
    const safe = employeeView(opened.state, cashier),
      offline = { ...cashier, online: false };
    expect(safe.stock).toHaveLength(0);
    expect(safe.bags[0]).not.toHaveProperty('openingEffect');
    expect(request(safe, id, 'bag', offline).state.requests.some((r) => r.openingVoid)).toBe(true);
  });
  it('bloquea el último conteo aprobado por artículo; un conteo ajeno o rechazado no bloquea', () => {
    const opened = open(active()),
      s = opened.state,
      bag = s.bags.at(-1)!;
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'audit',
      at: '2026-12-01T22:49:00.000Z',
      approvedAt: '2026-12-01T22:49:30.000Z',
      by: cashier.id,
      items: { ['sealed_bag:' + ids.plain]: 3 },
      notes: '',
    };
    s.counts.push(count);
    expect(openingBlock(s, bag)).toBeUndefined();
    count.items = { ['sealed_bag:' + ids.flavor]: 14 };
    expect(openingBlock(s, bag)).toMatch(/Ya hubo un conteo/);
    delete count.approvedAt;
    expect(openingBlock(s, bag)).toBeUndefined();
    const requested = request(s, bag.id);
    requested.state.counts[0].approvedAt = count.at;
    expect(() => review(requested.state, requested.result.referenceId!)).toThrow(/Ya hubo un conteo/);
  });
  it('anula un paquete individual de vasos con su contenido original aunque cambie la configuración', () => {
    const s = active(),
      sizeId = s.sizes[0].id,
      before = stockBalances(s),
      opened = execute(s, 'open_package', { sizeId, quantity: 2 });
    const requested = request(opened.state, opened.state.packages[0].id, 'package');
    requested.state.settings[0].cupPackageUnits = 77;
    const done = review(requested.state, requested.result.referenceId!).state;
    expect(done.packages.filter((p) => !p.voidedAt)).toHaveLength(1);
    expect(stockBalances(done)['package:' + sizeId]).toBe(before['package:' + sizeId] - 1);
    expect(stockBalances(done)['cup:' + sizeId]).toBe(s.settings[0].cupPackageUnits);
  });
  it('anula uno de varios paquetes de dulces y conserva el contenido y costo de los demás', () => {
    const s = active(),
      presentation = presentations(s)[0],
      article = 'candy_pack:' + presentation.id;
    s.stock.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      by: admin.id,
      at: earlier,
      article,
      quantity: 5,
      reason: 'initial',
      referenceId: ids.shift,
    });
    const opened = execute(s, 'v4', {
      action: 'open_candy',
      shiftId: ids.shift,
      presentationId: presentation.id,
      count: 3,
    });
    const requested = request(opened.state, opened.state.bags[1].id, 'candy'),
      done = review(requested.state, requested.result.referenceId!).state;
    expect(stockBalances(done)[article]).toBe(3);
    expect(stockBalances(done)[presentation.candyId]).toBeCloseTo(presentation.contents * 2, 6);
    expect(done.bags.filter((b) => b.candyLot && !b.voidedAt)).toHaveLength(2);
  });
  it('abre varios tipos en un comando offline atómico y revierte solo el paquete elegido', () => {
    const s = active();
    const gusanitos = 'supply:gomas-gusanitos';
    const bombones = 'supply:bombones';
    for (const article of [gusanitos, bombones]) {
      s.stock.push({
        id: crypto.randomUUID(),
        eventId: crypto.randomUUID(),
        by: admin.id,
        at: earlier,
        article: 'candy_pack:' + article,
        quantity: 5,
        reason: 'initial',
        referenceId: ids.shift,
      });
    }
    const action = 'open_candy_batch';
    const offline = { ...cashier, online: false };
    const command = cmd(
      'v4',
      { action, quantities: { [gusanitos]: 2, [bombones]: 1 }, offline: true },
      offline,
      { at },
    );
    const limited = employeeView(s, offline);
    expect(limited.stock).toHaveLength(0);
    const preview = applyCommand(limited, command, offline, at, undefined, { employeePreview: true });
    expect(preview.state.bags).toHaveLength(3);
    const bad = { ...command, payload: { action, quantities: { [gusanitos]: 2, [bombones]: 6 } } };
    expect(() => applyCommand(s, bad, offline, at)).toThrow(/Bombones/);
    expect(s.bags).toHaveLength(0);
    expect(stockBalances(s)['candy_pack:' + gusanitos]).toBe(5);
    expect(() => execute(s, 'v4', command.payload, support)).toThrow(/Sin permiso|responsable|apoyo/i);
    expect(() =>
      execute(s, 'v4', command.payload, { ...cashier, permissions: { inventory: false } }),
    ).toThrow(/permiso/i);
    expect(() => applyCommand(s, { ...command, shiftId: crypto.randomUUID() }, offline, at)).toThrow(
      /turno/i,
    );
    const opened = applyCommand(s, command, offline, '2026-12-01T22:47:00.000Z').state;
    expect(opened.bags.map((bag) => bag.openedAt)).toEqual([at, at, at]);
    expect(new Set(opened.bags.map((bag) => bag.id)).size).toBe(3);
    expect(applyCommand(opened, command, offline, at).state).toEqual(opened);
    expect(employeeView(opened, support).bags).toHaveLength(0);
    const [first, second, third] = opened.bags;
    const requested = request(opened, second.id, 'candy');
    const done = review(requested.state, requested.result.referenceId!).state;
    expect(done.bags.filter((bag) => !bag.voidedAt).map((bag) => bag.id)).toEqual([first.id, third.id]);
    expect(stockBalances(done)['candy_pack:' + gusanitos]).toBe(4);
    expect(stockBalances(done)['candy_pack:' + bombones]).toBe(4);
    const effective = effectiveOpeningMovements(done).filter((movement) => movement.reason === 'open_candy');
    expect(effective.map((movement) => movement.referenceId)).toEqual([
      first.id,
      first.id,
      third.id,
      third.id,
    ]);
    expect(
      effective.filter((movement) => movement.article === gusanitos).map((movement) => movement.quantity),
    ).toEqual([first.ounces]);
  });
  it('prioriza la solicitud pendiente sobre una apertura legítima posterior al reconciliar', () => {
    const first = open(active()),
      requested = request(first.state, first.result.referenceId!),
      second = open(requested.state, cashier, '2026-12-01T22:48:00.000Z'),
      s = second.state;
    const count: Count = {
      id: crypto.randomUUID(),
      kind: 'opening',
      shiftId: ids.shift,
      by: cashier.id,
      at: '2026-12-01T22:51:00.000Z',
      items: { ['sealed_bag:' + ids.flavor]: 14 },
      expectedItems: { ['sealed_bag:' + ids.flavor]: 13 },
      notes: '',
    };
    reconcileSealedBags(
      { state: s, command: cmd('v4', {}, other), actor: other, at: '2026-12-01T22:52:00.000Z' },
      count,
    );
    expect(s.bags.find((b) => b.id === first.result.referenceId)?.voidedAt).toBeTruthy();
    expect(s.bags.find((b) => b.id === second.result.referenceId)?.voidedAt).toBeUndefined();
    expect(s.requests.find((r) => r.id === requested.result.referenceId)?.status).toBe('approved');
  });
  it('aprobar un conteo capturado antes de anular no duplica el reintegro', () => {
    const opened = open(active()),
      requested = request(opened.state, opened.result.referenceId!),
      s = requested.state,
      count: Count = {
        id: crypto.randomUUID(),
        global: true,
        kind: 'audit',
        shiftId: ids.shift,
        by: cashier.id,
        at: '2026-12-01T22:49:00.000Z',
        items: { ['sealed_bag:' + ids.flavor]: 15 },
        expectedItems: { ['sealed_bag:' + ids.flavor]: 14 },
        openingVoidEventIds: [],
        notes: '',
      };
    s.counts.push(count);
    const reviewId = crypto.randomUUID();
    s.requests.push({
      id: reviewId,
      type: 'difference',
      by: cashier.id,
      at: count.at,
      referenceId: count.id,
      status: 'pending',
      notes: '',
    });
    const voided = review(s, requested.result.referenceId!).state;
    expect(countExpectedAfterVoids(voided, count)['sealed_bag:' + ids.flavor]).toBe(15);
    const final = execute(
      voided,
      'v4',
      { action: 'global_review', requestId: reviewId, approve: true, notes: 'Conteo físico' },
      admin,
      '2026-12-01T22:51:00.000Z',
    ).state;
    expect(stockBalances(final)['sealed_bag:' + ids.flavor]).toBe(15);
    expect(final.counts[0]).toEqual(count);
  });
  it('el mismo comando aceptado se reintenta sin duplicar movimientos', () => {
    const opened = open(active()),
      requested = request(opened.state, opened.result.referenceId!),
      command = cmd(
        'v4',
        { action: 'review_opening_void', requestId: requested.result.referenceId, approve: true },
        other,
        { at: '2026-12-01T22:50:00.000Z' },
      );
    const first = applyCommand(requested.state, command, other, command.at),
      again = applyCommand(first.state, command, other, command.at);
    expect(again.state.stock).toEqual(first.state.stock);
    expect(again.state.requests).toEqual(first.state.requests);
  });
});

it('el arqueo de apertura personalizado pide únicamente tres sabores sin efectivo ni vasos', () => {
  const s = active();
  s.shifts = [];
  s.flavors.push({ ...s.flavors[0], id: crypto.randomUUID(), name: 'Tercer sabor' });
  const items = s.flavors.map((f) => 'sealed_bag:' + f.id);
  const scheduled = execute(
    s,
    'start_audit',
    { when: 'next_opening', mode: 'custom', cash: false, items, payments: [] },
    admin,
  ).state;
  const requested = execute(scheduled, 'request_shift', {}, cashier).state,
    newShift = requested.shifts[0];
  const authorized = execute(requested, 'authorize_shift', { shiftId: newShift.id }, admin).state;
  expect(shiftCountArticles(authorized, authorized.shifts[0], 'opening').map((a) => a.id)).toEqual(items);
  expect(employeeView(authorized, cashier).shifts[0].blindOpening?.selection).toMatchObject({
    cash: false,
    items,
  });
  const counted = execute(
    authorized,
    'submit_blind_count',
    {
      kind: 'opening',
      shiftId: newShift.id,
      attempt: 1,
      items: Object.fromEntries(items.map((id) => [id, 0])),
    },
    cashier,
  ).state;
  expect(Object.keys(counted.counts.at(-1)!.items)).toEqual(items);
  expect(counted.counts.at(-1)!.cash).toBeUndefined();
  expect(employeeView(counted, cashier).counts.at(-1)?.expectedItems).toEqual({});
});

it('editar o quitar una programación invalida su identificador y conserva la activación ya iniciada', () => {
  const s = active(),
    scheduled = execute(s, 'start_audit', { scheduledAt: '2026-12-02T12:00:00.000Z' }, admin).state,
    id = scheduled.settings[0].scheduledSurpriseAudit!.id;
  const edited = execute(
    scheduled,
    'start_audit',
    { scheduleId: id, scheduledAt: '2026-12-02T13:00:00.000Z' },
    admin,
  ).state;
  expect(edited.settings[0].scheduledSurpriseAudit!.id).not.toBe(id);
  expect(() => execute(edited, 'start_audit', { scheduleId: id, cancel: true }, admin)).toThrow(
    /programación cambió/,
  );
  expect(
    execute(
      edited,
      'start_audit',
      { scheduleId: edited.settings[0].scheduledSurpriseAudit!.id, cancel: true },
      admin,
    ).state.settings[0].scheduledSurpriseAudit,
  ).toBeUndefined();
});
