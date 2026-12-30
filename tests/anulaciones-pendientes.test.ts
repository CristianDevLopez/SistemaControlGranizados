import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyCommand,
  cashExpected,
  closingExpectedCash,
  closingPreview,
  paymentsByMethod,
  stockBalances,
  visibleClosingPreview,
} from '../src/domain/engine.ts';
import { surplusChoices } from '../src/domain/loss-surplus.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier as cashierActor, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// Principio 3 en las anulaciones de venta: lo pendiente explica, nunca bloquea. Anular es solo para una
// venta mal registrada o que el cliente no quiso: todo vuelve al inventario, y lo que se botó se
// reporta aparte como daño. Mientras está pendiente, el cierre no espera la plata de esa venta (ni el
// efectivo ni el comprobante) y sí espera el vaso. Al decidirla no se cuenta dos veces: antes, aprobar
// después del conteo devolvía un vaso que el conteo ya había visto.

let clock = NOW;
beforeEach(() => {
  clock = NOW;
});
const later = () => {
  clock = new Date(Date.parse(clock) + 3600e3).toISOString();
};
const step = (s: State, type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) =>
  applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );

const BASE = 20000;
const size = () => fixture().sizes[0].id;
const cup = () => `cup:${size()}`;

/** Hay un paquete cerrado en bodega y el turno lo abre: 20 vasos sueltos. */
function ready(v5: boolean) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  if (v5) state.settings[0].v5 = { ...(state.settings[0].v5 ?? {}), activatedAt: NOW } as never;
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    article: `package:${size()}`,
    quantity: 1,
    reason: 'initial',
    referenceId: crypto.randomUUID(),
    by: ids.admin,
    at: NOW,
  });
  return run(state, 'open_package', { sizeId: size() }).state;
}

type Method = 'cash' | 'transfer';
/** El cajero vende y entrega un granizado. */
function sell(state: State, method: Method = 'cash') {
  const created = step(
    state,
    'create_order',
    { lines: [{ flavorId: ids.flavor, sizeId: size(), quantity: 1 }] },
    cashierActor,
  );
  const orderId = created.result.referenceId!;
  const paid = step(
    created.state,
    'pay',
    {
      orderId,
      deliver: true,
      ...(method === 'transfer' && { method: 'transfer', accountId: ids.location }),
    },
    cashierActor,
  ).state;
  return { state: paid, orderId, total: paid.orders.find((o) => o.id === orderId)!.total };
}

const ask = (state: State, orderId: string, reason = 'El cliente se arrepintió') =>
  step(state, 'request_void', { orderId, voidReason: reason, evidenceId: ids.photo }, cashierActor).state;

const decide = (state: State, approve: boolean) => {
  const request = state.requests.find((r) => r.type === 'void' && r.status === 'pending')!;
  return step(state, 'resolve_request', { requestId: request.id, approve }, admin).state;
};

/** Se botó el granizado ya servido (vaso, líquido y dulces): eso es un daño aparte. */
const reportThrown = (state: State) =>
  step(
    state,
    'report_damage',
    {
      loss: {
        kind: 'served',
        sizeId: size(),
        flavorIds: [ids.flavor],
        quantity: 1,
        withCandy: true,
        reasonType: 'Otro',
        reasonOther: 'El cliente no lo quiso',
        from: new Date(Date.parse(clock) - 1800e3).toISOString(),
        until: clock,
        notes: 'Se botó el granizado',
        evidenceId: ids.photo,
      },
    },
    cashierActor,
  ).state;
const decideDamage = (state: State, approve: boolean) => {
  const request = state.requests.find((r) => r.type === 'damage' && r.status === 'pending');
  return request ? step(state, 'resolve_request', { requestId: request.id, approve }, admin).state : state;
};

/** Igual que la pantalla del cajero: conteo a ciegas y segundo conteo si no cuadra. */
let recounted = false;
function count(state: State, cups: number, cash: number) {
  state = structuredClone(state);
  state.shifts[0].blindOpening = { depth: 'simple', status: 'matched' };
  const preview = visibleClosingPreview(state, state.shifts[0]);
  const payload = {
    shiftId: ids.shift,
    kind: 'closing',
    blind: true,
    cash,
    payments: preview.expectedPayments,
    items: {
      ...Object.fromEntries(Object.entries(preview.expectedItems).map(([id, n]) => [id, Math.max(0, n)])),
      [cup()]: cups,
    },
  };
  let s = step(state, 'submit_blind_count', { ...payload, attempt: 1 }, cashierActor).state;
  recounted = s.shifts[0].blindClosing?.status === 'recount';
  if (recounted)
    s = step(
      s,
      'submit_blind_count',
      {
        ...payload,
        attempt: 2,
        preview: visibleClosingPreview(s, s.shifts[0]),
        notes: 'Contamos otra vez',
      },
      cashierActor,
    ).state;
  return s;
}

/** El cajero deja todo el efectivo contado como base y entrega el cierre. */
function handOver(state: State) {
  if (state.shifts[0].closingReview?.automatic) return state;
  const counted = state.counts.find((c) => c.id === state.shifts[0].closingCountId)!;
  return step(
    state,
    'submit_closing',
    {
      shiftId: ids.shift,
      countId: counted.id,
      retained: counted.cash,
      sent: 0,
      verified: true,
      cashTotal: paymentsByMethod(state, ids.shift).cash,
      transferTotal: paymentsByMethod(state, ids.shift).transfer,
    },
    cashierActor,
  ).state;
}

/** Un admin propone el cierre con ajuste y, si hace falta, otro lo aprueba. */
function review(state: State, adminCups?: number) {
  if (state.shifts[0].closingReview?.automatic) return state;
  const staged = step(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: true,
      notes: 'Revisado',
      ...(adminCups !== undefined && { items: { [cup()]: adminCups } }),
    },
    other,
  );
  const last = staged.state.shifts[0].v4Reviews!.at(-1)!;
  if (last.status !== 'pending') return staged.state;
  return step(
    staged.state,
    'v4',
    { action: 'closing_resolve', shiftId: ids.shift, proposalId: last.id, approve: true, notes: 'Visto' },
    admin,
  ).state;
}

const cupMermas = (state: State) =>
  state.requests
    .filter((r) => r.merma?.article === cup() && !r.merma.superseded)
    .map((r) => `${r.merma!.type}:${r.merma!.quantity}`)
    .sort();
const cashMermas = (state: State) =>
  state.requests
    .filter((r) => r.merma?.article === 'cash' && !r.merma.superseded)
    .reduce((sum, r) => sum + r.merma!.quantity, 0);
/** Saldos del inventario sin los artículos en cero (un descuento revertido deja la clave en 0). */
const balances = (state: State) =>
  Object.fromEntries(
    Object.entries(stockBalances(state))
      .filter(([, n]) => Math.abs(n) > 1e-9)
      .map(([id, n]) => [id, Math.round(n * 1e6) / 1e6]),
  );
const closingCount = (state: State) => state.counts.find((c) => c.id === state.shifts[0].closingCountId)!;

describe('anulación pendiente · lo básico', () => {
  it('pendiente al contar: el cierre espera el vaso y no espera la plata', () => {
    const sale = sell(ready(false));
    const s = ask(sale.state, sale.orderId);
    const preview = visibleClosingPreview(s, s.shifts[0]);
    expect(preview.expectedItems[cup()]).toBe(20);
    expect(preview.expectedCash).toBe(BASE);
    expect(preview.cashFlow.voids).toBe(sale.total);
    expect(preview.cups[cup()]).toMatchObject({ sold: 1, voids: 1, other: 0 });
    const counted = count(s, 20, BASE);
    expect(recounted).toBe(false);
    expect(closingCount(counted).differences![cup()]).toBe(0);
    expect(closingCount(counted).difference).toBe(0);
    const request = s.requests.find((r) => r.type === 'void')!;
    expect(closingCount(counted).explainedVoids).toEqual({ [request.id]: { [cup()]: 1 } });
  });

  it('con Nequi y la venta corregida: el cierre espera un solo comprobante', () => {
    const first = sell(ready(false), 'transfer');
    later();
    const second = sell(first.state, 'transfer');
    later();
    const s = ask(second.state, first.orderId, 'Error en el pedido');
    const preview = visibleClosingPreview(s, s.shifts[0]);
    expect(preview.expectedPayments[`transfer:${ids.location}`]).toBe(second.total);
    expect(preview.expectedCash).toBe(BASE);
    const counted = count(s, 19, BASE);
    expect(recounted).toBe(false);
    const request = s.requests.find((r) => r.type === 'void')!;
    expect(closingCount(counted).voidTransfers).toEqual({
      [request.id]: { [`transfer:${ids.location}`]: first.total },
    });
  });
});

// ── Matriz: el resultado final no depende de cuándo se decide la anulación ──────────────────────

type When =
  | 'antes del conteo'
  | 'entre el conteo y la entrega'
  | 'entre la entrega y la revisión'
  | 'después de revisar';
const WHEN: When[] = [
  'antes del conteo',
  'entre el conteo y la entrega',
  'entre la entrega y la revisión',
  'después de revisar',
];

interface Case {
  name: string;
  approve: boolean;
  /** El pedido se registró mal y se registra de nuevo (dos ventas, un solo granizado). */
  corrected?: boolean;
  /** Además se botó el granizado ya servido y se reporta como daño. */
  thrown?: boolean;
  /** Vasos que de verdad quedan en el local. */
  cups: number;
  /** ¿Falta en la caja la plata de la venta anulada? */
  refunded: boolean;
  cupMermas: string[];
}
const CASES: Case[] = [
  {
    name: 'aprobada · el cliente no la quiso y no se preparó',
    approve: true,
    cups: 20,
    refunded: true,
    cupMermas: [],
  },
  {
    name: 'aprobada · se registró mal y se registró de nuevo',
    approve: true,
    corrected: true,
    cups: 19,
    refunded: true,
    cupMermas: [],
  },
  {
    name: 'aprobada · el cliente no la quiso, se botó y se reportó el daño',
    approve: true,
    thrown: true,
    cups: 19,
    refunded: true,
    cupMermas: ['Reportadas:1'],
  },
  {
    name: 'rechazada · no se preparó y la plata se devolvió',
    approve: false,
    cups: 20,
    refunded: true,
    cupMermas: [],
  },
  {
    name: 'rechazada · sí se sirvió y la plata está',
    approve: false,
    cups: 19,
    refunded: false,
    cupMermas: [],
  },
  {
    name: 'rechazada · sí se sirvió y falta la plata',
    approve: false,
    cups: 19,
    refunded: true,
    cupMermas: [],
  },
  {
    name: 'rechazada · se registró de nuevo y falta la plata de la primera',
    approve: false,
    corrected: true,
    cups: 19,
    refunded: true,
    cupMermas: [],
  },
];

interface Setup {
  v5: boolean;
  method: Method;
  short: number;
  /** El cajero cuenta un vaso de menos y el admin lo corrige en la revisión. */
  miscount?: boolean;
}

/** Quien la pidió la retira antes de entregar el cierre (AC-10): mismo efecto que un rechazo. */
const withdraw = (state: State) => {
  const request = state.requests.find((r) => r.type === 'void' && r.status === 'pending')!;
  return step(state, 'withdraw_request', { requestId: request.id }, cashierActor).state;
};

function scenario(setup: Setup, c: Case, when: When, withdrawn = false) {
  clock = NOW;
  const first = sell(ready(setup.v5), setup.method);
  let state = first.state;
  let drawer = BASE;
  if (setup.method === 'cash' && !c.refunded) drawer += first.total;
  if (c.corrected) {
    // El pedido corregido se cobra aparte y se entrega con el granizado ya preparado.
    later();
    const second = sell(state, setup.method);
    state = second.state;
    if (setup.method === 'cash') drawer += second.total;
  }
  later();
  state = ask(state, first.orderId, c.corrected ? 'Error en el pedido' : 'El cliente se arrepintió');
  if (c.thrown) state = reportThrown(state);
  const decideAll = (s: State) => decideDamage(withdrawn ? withdraw(s) : decide(s, c.approve), true);
  const counted = c.cups - (setup.miscount ? 1 : 0);
  if (when === 'antes del conteo') {
    later();
    state = decideAll(state);
  }
  later();
  state = count(state, counted, drawer - setup.short);
  if (when === 'entre el conteo y la entrega') {
    later();
    state = decideAll(state);
  }
  later();
  state = handOver(state);
  if (when === 'entre la entrega y la revisión') {
    later();
    state = decideAll(state);
  }
  later();
  state = review(state, setup.miscount ? c.cups : undefined);
  if (when === 'después de revisar') {
    later();
    state = decideAll(state);
  }
  return { state, total: first.total, orderId: first.orderId };
}

const SETUPS: Setup[] = [
  { v5: false, method: 'cash', short: 0 },
  { v5: false, method: 'cash', short: 1000 },
  { v5: false, method: 'transfer', short: 0 },
  { v5: false, method: 'cash', short: 0, miscount: true },
  { v5: true, method: 'cash', short: 0 },
  { v5: true, method: 'cash', short: 1000 },
  { v5: true, method: 'transfer', short: 0 },
  { v5: true, method: 'cash', short: 0, miscount: true },
];

for (const setup of SETUPS) {
  const label = [
    setup.v5 ? 'inventario v5' : 'sin v5',
    setup.method === 'cash' ? 'efectivo' : 'Nequi',
    setup.short ? 'faltan $1.000' : '',
    setup.miscount ? 'el admin corrige el conteo' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  describe(`anulaciones · ${label}`, () => {
    for (const c of CASES) {
      // Referencia: decidida antes de contar, el conteo ya ve el resultado.
      const baseline = () => scenario({ ...setup, miscount: false }, c, 'antes del conteo').state;
      for (const when of WHEN)
        it(`${c.name} · ${when}`, () => {
          const { state, total, orderId } = scenario(setup, c, when);
          // Vasos: lo que de verdad hay, sin contar dos veces.
          expect(stockBalances(state)[cup()]).toBe(c.cups);
          // Todo el inventario (líquido, dulces) queda igual que si se hubiera decidido antes de contar.
          expect(balances(state)).toEqual(balances(baseline()));
          expect(cupMermas(state)).toEqual(c.cupMermas);
          // Plata: si se rechaza, la venta sigue y lo que falte es faltante del turno.
          const missing = setup.method === 'cash' && !c.approve && c.refunded ? total : 0;
          expect(cashMermas(state)).toBe(missing + setup.short);
          const order = state.orders.find((o) => o.id === orderId)!;
          expect(order.status).toBe(c.approve ? 'voided' : 'paid');
        });
      // Retirarla mientras el turno sigue abierto deja exactamente lo mismo que si un admin la rechaza.
      if (!c.approve)
        for (const when of ['antes del conteo', 'entre el conteo y la entrega'] as const)
          it(`${c.name.replace('rechazada', 'retirada por quien la pidió')} · ${when}`, () => {
            const rejected = scenario(setup, c, when).state;
            const { state } = scenario(setup, c, when, true);
            const request = state.requests.find((r) => r.type === 'void')!;
            expect(request).toMatchObject({
              status: 'rejected',
              resolutionNotes: 'Retirada por quien la pidió.',
            });
            expect(request.withdrawnAt).toBeTruthy();
            expect(balances(state)).toEqual(balances(rejected));
            expect(cupMermas(state)).toEqual(cupMermas(rejected));
            expect(cashMermas(state)).toBe(cashMermas(rejected));
            // Igual salvo los ids, que cambian en cada corrida.
            const review = (s: State) => ({ ...s.shifts[0].closingReview, countId: undefined });
            expect(review(state)).toEqual(review(rejected));
            expect(state.shifts[0].v4Reviews?.at(-1)?.count.paymentDifferences).toEqual(
              rejected.shifts[0].v4Reviews?.at(-1)?.count.paymentDifferences,
            );
            expect(state.orders.find((o) => o.id === request.referenceId)!.status).toBe('paid');
          });
    }
  });
}

// ── Transición: anulaciones pedidas en la versión anterior (sin «¿Se alcanzó a preparar?») ────────

const legacy = JSON.parse(
  readFileSync(new URL('./fixtures/anulaciones-version-anterior.json', import.meta.url), 'utf8'),
) as Record<string, State>;

for (const v5 of [false, true])
  for (const cups of [19, 20])
    for (const stage of ['contado', 'entregado', 'revisado'] as const)
      for (const approve of [true, false])
        for (const reviewFirst of stage === 'revisado' ? [false] : [false, true]) {
          const name = [
            v5 ? 'inventario v5' : 'sin v5',
            `${cups} vasos contados`,
            `cierre ${stage} en la versión anterior`,
            approve ? 'aprobada' : 'rechazada',
            reviewFirst ? 'después de revisar' : 'antes de revisar',
          ].join(' · ');
          it(`versión anterior · ${name}`, () => {
            clock = '2026-10-24T06:00:00.000Z'; // después de todo lo guardado
            let s = structuredClone(legacy[`${v5 ? 'v5' : 'v4'}-${cups}-${stage}`]);
            const total = s.orders[0].total;
            if (!reviewFirst) {
              later();
              s = decide(s, approve);
            }
            if (stage === 'contado') {
              later();
              s = handOver(s);
            }
            if (stage !== 'revisado') {
              later();
              s = review(s);
            }
            if (reviewFirst) {
              later();
              s = decide(s, approve);
            }
            // El conteo ya vio el vaso que no se preparó: aprobar no lo devuelve otra vez (antes, 21).
            expect(stockBalances(s)[cup()]).toBe(cups);
            expect(cupMermas(s)).toEqual([]);
            // En la caja faltaba la plata de la venta y $1.000: si se aprueba, solo faltan los $1.000.
            expect(cashMermas(s)).toBe(1000 + (approve ? 0 : total));
          });
        }

// ── Casos puntuales ─────────────────────────────────────────────────────────────────────────────

describe('anulaciones · casos puntuales', () => {
  it('pide el motivo; «Otro» pide escribir qué pasó; con los demás la nota es opcional', () => {
    const sale = sell(ready(false));
    const base = { orderId: sale.orderId, evidenceId: ids.photo };
    const ask = (payload: Record<string, unknown>) =>
      step(sale.state, 'request_void', { ...base, ...payload }, cashierActor);
    expect(() => ask({})).toThrow('Selecciona el motivo');
    expect(() => ask({ voidReason: 'Se botó' })).toThrow('Selecciona el motivo');
    expect(() => ask({ voidReason: 'Otro' })).toThrow('Cuenta qué pasó');
    const other = ask({ voidReason: 'Otro', notes: 'Pagó con otro pedido' });
    expect(other.state.requests.at(-1)).toMatchObject({ voidReason: 'Otro', notes: 'Pagó con otro pedido' });
    const plain = ask({ voidReason: 'Se registró dos veces' });
    expect(plain.state.requests.at(-1)).toMatchObject({ voidReason: 'Se registró dos veces', notes: '' });
  });

  // La función se publica antes que la web: una caja con la versión anterior, o con la solicitud en
  // cola sin conexión, manda los motivos del formulario anterior con su «Motivo» escrito.
  const LEGACY = [
    'No se cobró / error al digitar',
    'Se le devolvió al cliente',
    'Se cambió por otro producto',
  ];
  for (const [who, actor] of [
    ['encargado', cashierActor],
    ['admin', other],
  ] as const)
    for (const reason of LEGACY)
      it(`formulario anterior · ${who} · «${reason}» con nota y foto, venta por Nequi: se crea y conserva el motivo`, () => {
        const sale = sell(ready(false), 'transfer');
        const payload = { orderId: sale.orderId, voidReason: reason, evidenceId: ids.photo };
        expect(() => step(sale.state, 'request_void', payload, actor)).toThrow('Motivo es obligatorio');
        expect(() =>
          step(sale.state, 'request_void', { ...payload, evidenceId: undefined, notes: 'x' }, actor),
        ).toThrow();
        const s = step(sale.state, 'request_void', { ...payload, notes: 'Lo digité dos veces' }, actor).state;
        expect(s.requests.at(-1)).toMatchObject({
          type: 'void',
          status: 'pending',
          voidReason: reason,
          notes: 'Lo digité dos veces',
          evidenceId: ids.photo,
        });
        expect(s.orders.find((o) => o.id === sale.orderId)!.status).toBe('void_requested');
      });

  for (const approve of [true, false])
    it(`formulario anterior · pendiente al contar y ${approve ? 'aprobada' : 'rechazada'} después: igual que con los motivos nuevos`, () => {
      const first = sell(ready(false), 'transfer');
      later();
      const second = sell(first.state, 'transfer');
      later();
      let s = step(
        second.state,
        'request_void',
        {
          orderId: first.orderId,
          voidReason: 'Se cambió por otro producto',
          notes: 'Era otro sabor',
          evidenceId: ids.photo,
        },
        cashierActor,
      ).state;
      const key = `transfer:${ids.location}`;
      expect(visibleClosingPreview(s, s.shifts[0]).expectedPayments[key]).toBe(second.total);
      later();
      s = count(s, 19, BASE);
      expect(recounted).toBe(false);
      later();
      s = review(handOver(decide(s, approve)));
      expect(stockBalances(s)[cup()]).toBe(19);
      expect(cupMermas(s)).toEqual([]);
      if (!approve) {
        const proposal = s.shifts[0].v4Reviews!.at(-1)!;
        expect(proposal.count.paymentDifferences![key]).toBe(-first.total);
      }
    });

  it('el cliente no lo quiso y se botó: la anulación devuelve todo y el daño deja la pérdida', () => {
    const sale = sell(ready(false));
    const before = balances(sale.state);
    later();
    let s = reportThrown(ask(sale.state, sale.orderId));
    later();
    s = decideDamage(decide(s, true), true);
    // Vaso, líquido y dulces: lo mismo que dejó la venta, porque se botó lo que se sirvió.
    expect(balances(s)).toEqual(before);
    const losses = s.requests.filter((r) => r.merma?.type === 'Reportadas' && !r.merma.superseded);
    expect(losses.map((r) => r.merma!.article)).toContain(cup());
    expect(losses.map((r) => r.merma!.article)).toContain(`liquid:${ids.flavor}`);
    expect(cashExpected(s, ids.shift)).toBe(BASE);
  });

  for (const v5 of [false, true]) {
    const mode = v5 ? 'inventario v5' : 'sin v5';
    for (const approve of [true, false])
      it(`pedida después del conteo · ${mode} · ${approve ? 'aprobada' : 'rechazada'}`, () => {
        // No se preparó y la plata se devolvió antes de contar, pero la anulación se pidió después.
        const sale = sell(ready(v5));
        const cups = 20;
        later();
        let s = count(sale.state, cups, BASE);
        later();
        s = ask(s, sale.orderId);
        later();
        s = decide(s, approve);
        later();
        s = review(handOver(s));
        expect(stockBalances(s)[cup()]).toBe(cups);
        expect(cupMermas(s)).toEqual([]);
        expect(cashMermas(s)).toBe(approve ? 0 : sale.total);
      });

    it(`pedida después del conteo y aprobada · ${mode}: ese sobrante no sirve para conciliar otra merma`, () => {
      const sale = sell(ready(v5));
      later();
      let s = count(sale.state, 20, BASE);
      later();
      s = review(handOver(ask(s, sale.orderId)));
      later();
      s = decide(s, true);
      const reviewed = s.counts.find((c) => c.id === s.shifts[0].closingReview!.countId)!;
      expect(reviewed.differences![cup()]).toBe(1);
      // Una merma abierta de vasos de antes de ese conteo.
      s.requests.push({
        id: crypto.randomUUID(),
        type: 'damage',
        by: ids.admin,
        at: NOW,
        status: 'approved',
        referenceId: ids.shift,
        notes: '',
        merma: {
          type: 'Cierre',
          article: cup(),
          quantity: 1,
          unitCost: 0,
          saleValue: 0,
          shiftId: ids.shift,
          sourceId: 'otra',
          accountingAt: NOW,
          state: 'open',
          recoveries: [],
          history: [],
        },
      } as never);
      expect(surplusChoices(s, s.requests.at(-1)!).map((choice) => choice.count.id)).not.toContain(
        reviewed.id,
      );
    });

    it(`dos anulaciones en el turno · ${mode}: aprobar una después de revisar no infla el faltante`, () => {
      const first = sell(ready(v5));
      later();
      const second = sell(first.state);
      later();
      let s = ask(second.state, first.orderId);
      later();
      s = ask(s, second.orderId);
      later();
      s = review(handOver(count(s, 20, BASE)));
      expect(cashMermas(s)).toBe(0);
      later();
      s = step(
        s,
        'resolve_request',
        { requestId: s.requests.find((r) => r.referenceId === first.orderId)!.id, approve: true },
        admin,
      ).state;
      expect(cashMermas(s)).toBe(0);
      later();
      s = step(
        s,
        'resolve_request',
        { requestId: s.requests.find((r) => r.referenceId === second.orderId)!.id, approve: false },
        admin,
      ).state;
      expect(cashMermas(s)).toBe(second.total);
      expect(stockBalances(s)[cup()]).toBe(20);
    });

    for (const approve of [true, false])
      it(`la revisión antigua y la nueva esperan lo mismo · ${mode} · ${approve ? 'aprobada' : 'rechazada'} después del conteo`, () => {
        const sale = sell(ready(v5));
        later();
        let s = handOver(count(ask(sale.state, sale.orderId), 20, BASE - 1000));
        later();
        s = decide(s, approve);
        const counted = closingCount(s);
        const old = closingPreview(s, ids.shift, counted);
        expect(old.expectedItems[cup()]).toBe(approve ? 20 : 19);
        expect(old.expectedCash).toBe(approve ? BASE : BASE + sale.total);
        expect(closingExpectedCash(s, s.shifts[0], counted)).toBe(old.expectedCash);
        s = review(s);
        const proposal = s.shifts[0].v4Reviews!.at(-1)!;
        expect(proposal.expected.items[cup()]).toBe(old.expectedItems[cup()]);
        expect(proposal.expected.cash).toBe(old.expectedCash);
      });

    it(`rechazada entre el conteo y la entrega · ${mode}: el cierre ya no se aprueba solo`, () => {
      const sale = sell(ready(v5));
      later();
      let s = count(ask(sale.state, sale.orderId), 20, BASE);
      expect(recounted).toBe(false);
      later();
      s = handOver(decide(s, false));
      expect(s.shifts[0].closingReview?.automatic).toBeFalsy();
    });

    it(`Nequi · venta corregida, rechazada entre el conteo y la entrega · ${mode}: el admin ve el comprobante que falta`, () => {
      const first = sell(ready(v5), 'transfer');
      later();
      const second = sell(first.state, 'transfer');
      later();
      let s = count(ask(second.state, first.orderId, 'Error en el pedido'), 19, BASE);
      expect(recounted).toBe(false);
      later();
      s = handOver(decide(s, false));
      expect(s.shifts[0].closingReview?.automatic).toBeFalsy();
      s = review(s);
      const key = `transfer:${ids.location}`;
      const proposal = s.shifts[0].v4Reviews!.at(-1)!;
      expect(proposal.count.expectedPayments![key]).toBe(first.total + second.total);
      expect(proposal.count.paymentDifferences![key]).toBe(-first.total);
    });

    it(`aprobada entre el conteo y la entrega · ${mode}: el cierre que cuadró se aprueba solo`, () => {
      const sale = sell(ready(v5));
      later();
      let s = count(ask(sale.state, sale.orderId), 20, BASE);
      later();
      s = handOver(decide(s, true));
      expect(s.shifts[0].closingReview?.automatic).toBe(true);
      expect(stockBalances(s)[cup()]).toBe(20);
    });
  }
});
