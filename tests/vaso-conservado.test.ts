import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyCommand, stockBalances, visibleClosingPreview } from '../src/domain/engine.ts';
import { lossPreview, lossQuoteInput } from '../src/domain/reported-loss.ts';
import { candyRecipe, defaultCandies } from '../src/domain/v4-catalog.ts';
import { createGateway } from '../src/server/gateway.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// E-05: el cliente quería otro sabor y el granizado era combinado. Se bota el líquido y los dulces y
// se vuelve a servir en el mismo vaso. La venta sigue y se reporta el daño: con «Se conservó el
// vaso» solo se pierde lo que se botó, sin vaso y sin venta perdida.

let clock = NOW;
const step = (s: State, type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) => {
  clock = new Date(Date.parse(clock) + 600e3).toISOString();
  const applied = applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );
  expect(applied.result.status, applied.result.message).toBe('accepted');
  return applied;
};
const size = () => fixture().sizes[0];
const cup = () => `cup:${size().id}`;
const liquid = `liquid:${ids.flavor}`;

function ready() {
  clock = NOW;
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    article: `package:${size().id}`,
    quantity: 1,
    reason: 'initial',
    referenceId: crypto.randomUUID(),
    by: ids.admin,
    at: NOW,
  });
  return run(state, 'open_package', { sizeId: size().id }).state;
}

const loss = (keptCup: boolean) => ({
  kind: 'served',
  sizeId: size().id,
  flavorIds: [ids.flavor],
  quantity: 1,
  withCandy: true,
  keptCup,
  reasonType: 'Otro',
  reasonOther: 'El cliente quería otro sabor',
  from: new Date(Date.parse(clock) - 600e3).toISOString(),
  until: clock,
  notes: 'Se botó y se sirvió en el mismo vaso',
  evidenceId: ids.photo,
});

describe('daño de granizado servido con el vaso conservado', () => {
  it('el cálculo no cuenta el vaso ni la venta, y sí el líquido y los dulces', () => {
    const state = ready();
    const kept = lossPreview(state, loss(true), clock);
    const whole = lossPreview(state, loss(false), clock);
    const candy = candyRecipe(state, size().id);
    expect(Object.keys(candy).length).toBeGreaterThan(0);
    expect(kept.components).toEqual({ [liquid]: size().ounces, ...candy });
    expect(whole.components).toEqual({ [cup()]: size().cups, [liquid]: size().ounces, ...candy });
    // MR-23: un daño vale su costo de mercancía; ni el vaso conservado ni el granizado entero llevan venta.
    expect(kept).not.toHaveProperty('saleArticle');
    expect(whole).not.toHaveProperty('saleArticle');
    expect(kept.description).toContain('se conservó el vaso');
    expect(whole.description).not.toContain('vaso');
    // La consulta de costo del cajero lleva la casilla.
    expect(lossQuoteInput({ ...loss(true) }, 'served', 'closed')).toMatchObject({ keptCup: true });
  });

  it('pendiente al contar: el cierre espera todos los vasos (sin la casilla esperaba uno menos)', () => {
    const state = ready();
    const before = visibleClosingPreview(state, state.shifts[0]).expectedItems[cup()];
    const kept = step(state, 'report_damage', { loss: loss(true) }, cashier).state;
    const whole = step(state, 'report_damage', { loss: loss(false) }, cashier).state;
    expect(visibleClosingPreview(kept, kept.shifts[0]).expectedItems[cup()]).toBe(before);
    expect(visibleClosingPreview(whole, whole.shifts[0]).expectedItems[cup()]).toBe(before - size().cups);
  });

  it('aprobado: baja el líquido y los dulces, los vasos quedan igual y no hay venta perdida', () => {
    const start = ready();
    const reported = step(start, 'report_damage', { loss: loss(true) }, cashier);
    const approved = step(
      reported.state,
      'resolve_request',
      { requestId: reported.result.referenceId, approve: true },
      admin,
    ).state;
    const before = stockBalances(start),
      after = stockBalances(approved);
    expect(after[cup()]).toBe(before[cup()]);
    expect(after[liquid]).toBeCloseTo((before[liquid] ?? 0) - size().ounces, 6);
    for (const [candy, n] of Object.entries(candyRecipe(start, size().id)))
      expect(after[candy]).toBeCloseTo((before[candy] ?? 0) - n, 6);
    const mermas = approved.requests.filter((r) => r.merma?.type === 'Reportadas' && !r.merma.superseded);
    expect(mermas.map((r) => r.merma!.article)).not.toContain(cup());
    expect(mermas.map((r) => r.merma!.article)).toContain(liquid);
    expect(mermas.every((r) => !r.merma!.saleValue)).toBe(true);
  });

  it('sin marcar la casilla sigue igual: el vaso se cuenta como perdido', () => {
    const start = ready();
    const reported = step(start, 'report_damage', { loss: loss(false) }, cashier);
    const approved = step(
      reported.state,
      'resolve_request',
      { requestId: reported.result.referenceId, approve: true },
      admin,
    ).state;
    expect(stockBalances(approved)[cup()]).toBe(stockBalances(start)[cup()]! - size().cups);
  });
});

describe('vaso conservado por la API y PostgreSQL', () => {
  let db: PgBackend, api: ReturnType<typeof createGateway>, branchId: string;
  beforeAll(async () => {
    db = await PgBackend.create();
    branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
    api = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
  }, 60000);
  afterAll(async () => await db?.db.close());
  const post = async (path: string, body: unknown, actor: Actor) =>
    (
      await api(
        new Request(`http://localhost/dexter/${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + actor.id,
            'x-device-id': actor.deviceId,
            'x-device-token': 'test-device-token',
            'x-branch-id': branchId,
          },
          body: JSON.stringify(body),
        }),
      )
    ).json();
  const command = async (type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) => {
    const loaded = await db.load();
    const result = await post(
      'commands',
      {
        commands: [
          { ...cmd(type, payload, actor, { configVersion: loaded.state.settings[0].version }), branchId },
        ],
      },
      actor,
    );
    return result.results[0];
  };

  it('la consulta de costo del cajero y el reporte aprobado respetan la casilla', async () => {
    clock = NOW;
    const sizeId = (await db.load()).state.sizes[0].id;
    const body = { kind: 'served', flavorIds: [ids.flavor], sizeId, quantity: 1, keptCup: true };
    const preview = await post('loss-preview', body, cashier);
    expect(preview.description).toContain('se conservó el vaso');
    expect(preview).not.toHaveProperty('components');
    const report = await command(
      'report_damage',
      {
        loss: {
          ...body,
          reasonType: 'Derrame',
          from: new Date(Date.parse(NOW) - 600000).toISOString(),
          until: new Date(Date.parse(NOW) - 300000).toISOString(),
          notes: 'Se botó y se sirvió en el mismo vaso',
          evidenceId: ids.photo,
        },
      },
      admin,
    );
    expect(report.status, JSON.stringify(report)).toBe('accepted');
    const approved = await command(
      'resolve_request',
      { requestId: report.referenceId, approve: true },
      other,
    );
    expect(approved.status, JSON.stringify(approved)).toBe('accepted');
    const moves = (await db.load()).state.stock.filter(
      (m) => m.referenceId === report.referenceId && m.reason === 'reported_loss',
    );
    expect(moves.map((m) => m.article)).toEqual([`liquid:${ids.flavor}`]);
  });
});
