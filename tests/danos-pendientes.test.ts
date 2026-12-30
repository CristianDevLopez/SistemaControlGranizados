import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyCommand, stockBalances, visibleClosingPreview } from '../src/domain/engine.ts';
import { surplusChoices } from '../src/domain/loss-surplus.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier as cashierActor, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// Principio 3: lo pendiente explica, nunca bloquea. Un daño pendiente cuenta como explicado en el
// conteo; si se aprueba queda solo como pérdida reportada y si se rechaza pasa a merma del turno
// solo lo que de verdad falta. Antes, un daño aprobado después del conteo se descontaba dos veces.

// La hora en que el servidor recibe los comandos (para probar lo que llega después del conteo).
let clock = NOW;
beforeEach(() => {
  clock = NOW;
});
const later = () => {
  clock = new Date(Date.parse(NOW) + 3600e3).toISOString();
};
const step = (s: State, type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) =>
  applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );

const size = () => fixture().sizes[0].id;
const cup = () => `cup:${size()}`;

/** Hay un paquete cerrado en bodega y el turno lo abre: 20 vasos sueltos. */
function ready(v5: boolean, configure: (state: State) => void = () => {}) {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  if (v5) state.settings[0].v5 = { ...(state.settings[0].v5 ?? {}), activatedAt: NOW } as never;
  configure(state);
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

/** El cajero reporta 4 vasos dañados. */
const report = (state: State) =>
  run(state, 'report_damage', {
    loss: {
      kind: 'cups',
      sizeId: size(),
      quantity: 4,
      reasonType: 'Derrame',
      from: new Date(Date.parse(NOW) - 3600e3).toISOString(),
      until: NOW,
      notes: 'Se cayeron',
      evidenceId: ids.photo,
    },
  });

/** Igual que la pantalla del cajero: conteo a ciegas y segundo conteo si no cuadra. */
let recounted = false;
function count(state: State, cups: number, short: number) {
  state = structuredClone(state);
  state.shifts[0].blindOpening = { depth: 'simple', status: 'matched' };
  const preview = visibleClosingPreview(state, state.shifts[0]);
  const payload = {
    shiftId: ids.shift,
    kind: 'closing',
    blind: true,
    cash: preview.expectedCash - short,
    payments: preview.expectedPayments,
    items: {
      ...Object.fromEntries(Object.entries(preview.expectedItems).map(([id, n]) => [id, Math.max(0, n)])),
      [cup()]: cups,
    },
  };
  let s = run(state, 'submit_blind_count', { ...payload, attempt: 1 }).state;
  recounted = s.shifts[0].blindClosing?.status === 'recount';
  if (recounted)
    s = run(s, 'submit_blind_count', {
      ...payload,
      attempt: 2,
      preview: visibleClosingPreview(s, s.shifts[0]),
      notes: 'Contamos otra vez',
    }).state;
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
      cashTotal: 0,
      transferTotal: 0,
    },
    cashierActor,
  ).state;
}

const close = (state: State, cups: number, short: number) => handOver(count(state, cups, short));

/**
 * Un admin propone el cierre con ajuste de inventario y, si hace falta, otro lo aprueba. Con
 * `adminCups` el primer admin corrige los vasos en «Conteo del admin».
 */
function review(state: State, adminCups?: number) {
  if (state.shifts[0].closingReview?.automatic) return state; // cuadró y se aprobó solo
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

const decide = (state: State, approve: boolean) => {
  const request = state.requests.find((r) => r.type === 'damage' && r.status === 'pending')!;
  return step(state, 'resolve_request', { requestId: request.id, approve }, admin).state;
};
/** Quien lo reportó lo retira antes de entregar el cierre (AC-10): mismo efecto que un rechazo. */
const withdraw = (state: State) => {
  const request = state.requests.find((r) => r.type === 'damage' && r.status === 'pending')!;
  const next = step(state, 'withdraw_request', { requestId: request.id }, cashierActor).state;
  expect(next.requests.find((r) => r.id === request.id)).toMatchObject({ status: 'rejected' });
  expect(next.requests.find((r) => r.id === request.id)!.withdrawnAt).toBeTruthy();
  return next;
};
const refusals = [
  ['rechazado', (state: State) => decide(state, false)],
  ['retirado por quien lo reportó', withdraw],
] as const;
const mermas = (state: State) =>
  state.requests
    .filter((r) => r.merma?.article === cup() && !r.merma.superseded)
    .map((r) => `${r.merma!.type}:${r.merma!.quantity}`)
    .sort();
const closingCount = (state: State) => state.counts.find((c) => c.id === state.shifts[0].closingCountId)!;
const cierre = (missing: number) => (missing > 0 ? [`Cierre:${missing}`] : []);

for (const v5 of [false, true])
  for (const short of [0, 1000]) {
    const mode = `${v5 ? 'inventario v5' : 'sin v5'}${short ? ' · falta plata y lo revisa un admin' : ''}`;
    describe(`daños pendientes en el cierre · ${mode}`, () => {
      it('aprobado antes de contar: queda como estaba (16 vasos, solo pérdida reportada)', () => {
        let s = decide(report(ready(v5)).state, true);
        s = review(close(s, 16, short));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('pendiente al contar: el conteo lo da por explicado y no pide segundo conteo', () => {
        const r = report(ready(v5));
        const s = close(r.state, 16, short);
        expect(recounted).toBe(short > 0);
        if (short) expect(s.shifts[0].closingReview?.automatic).toBeFalsy();
        expect(closingCount(s).expectedItems![cup()]).toBe(16);
        expect(closingCount(s).differences![cup()]).toBe(0);
        expect(closingCount(s).explainedDamage).toEqual({ [r.result.referenceId!]: { [cup()]: 4 } });
      });

      it('aprobado entre el conteo y la revisión: se descuenta una sola vez', () => {
        let s = close(report(ready(v5)).state, 16, short);
        later();
        s = review(decide(s, true));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('aprobado después de revisar el cierre: se descuenta una sola vez', () => {
        let s = review(close(report(ready(v5)).state, 16, short));
        expect(mermas(s)).toEqual([]);
        later();
        s = decide(s, true);
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      // Se contaron 16, 18 o 20: al rechazar, la merma es solo lo que de verdad falta (4, 2 o nada).
      for (const cups of [16, 18, 20]) {
        it(`rechazado entre el conteo y la revisión, con ${cups} contados: merma de ${20 - cups}`, () => {
          let s = close(report(ready(v5)).state, cups, short);
          later();
          s = review(decide(s, false));
          expect(stockBalances(s)[cup()]).toBe(cups);
          expect(mermas(s)).toEqual(cierre(20 - cups));
        });

        it(`rechazado después de revisar el cierre, con ${cups} contados: merma de ${20 - cups}`, () => {
          let s = review(close(report(ready(v5)).state, cups, short));
          later();
          s = decide(s, false);
          expect(stockBalances(s)[cup()]).toBe(cups);
          expect(mermas(s)).toEqual(cierre(20 - cups));
          for (const r of s.requests.filter((x) => x.merma?.article === cup())) {
            expect(r.merma!.shiftId).toBe(ids.shift);
            // El sobrante de ese conteo ya lo explica el daño que no pasó: no se ofrece para conciliar.
            expect(surplusChoices(s, r).map((choice) => choice.count.shiftId)).not.toContain(ids.shift);
          }
        });
      }

      for (const [how, refuse] of refusals)
        it(`${how} antes de contar: es un faltante normal del cierre`, () => {
          let s = refuse(report(ready(v5)).state);
          s = close(s, 16, short);
          expect(recounted).toBe(true);
          expect(closingCount(s).differences![cup()]).toBe(-4);
          s = review(s);
          expect(stockBalances(s)[cup()]).toBe(16);
          expect(mermas(s)).toEqual(['Cierre:4']);
        });
    });
  }

// El conteo cuadró y el daño se rechaza antes de entregar el efectivo: ya no cuadra, así que el
// cierre no se aprueba solo y la merma la registra la revisión, una sola vez.
for (const v5 of [false, true])
  describe(`rechazo entre el conteo y la entrega · ${v5 ? 'inventario v5' : 'sin v5'}`, () => {
    for (const [how, refuse] of refusals)
      it(`${how} antes de entregar: el cierre pasa a revisión y queda una merma de 4`, () => {
        let s = count(report(ready(v5)).state, 16, 0);
        expect(recounted).toBe(false);
        later();
        s = handOver(refuse(s));
        expect(s.shifts[0].closingReview?.automatic).toBeFalsy();
        expect(s.shifts[0].closingReview?.status).toBe('pending');
        expect(mermas(s)).toEqual([]);
        s = review(s);
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Cierre:4']);
      });

    it('después de entregar el cierre ya no se puede retirar: lo decide un admin', () => {
      const s = handOver(count(report(ready(v5)).state, 16, 0));
      expect(() => withdraw(s)).toThrow(/[Tt]urno (ya se cerró|cerrado)/);
    });

    it('rechazado después de entregar: el cierre se aprobó solo y queda una merma de 4', () => {
      let s = handOver(count(report(ready(v5)).state, 16, 0));
      expect(s.shifts[0].closingReview?.automatic).toBe(true);
      later();
      s = decide(s, false);
      expect(stockBalances(s)[cup()]).toBe(16);
      expect(mermas(s)).toEqual(['Cierre:4']);
    });
  });

// El admin corrige el conteo del cajero en la revisión. La merma sale del conteo definitivo, se
// rechace el daño antes o después de revisar, y el inventario no se vuelve a mover.
const corrections = [
  { counted: 16, corrected: 20 },
  { counted: 16, corrected: 18 },
  { counted: 20, corrected: 16 },
];
for (const v5 of [false, true])
  describe(`el admin corrige el conteo en la revisión · ${v5 ? 'inventario v5' : 'sin v5'}`, () => {
    for (const { counted, corrected } of corrections) {
      it(`de ${counted} a ${corrected}, rechazando el daño antes de revisar: merma de ${20 - corrected}`, () => {
        let s = close(report(ready(v5)).state, counted, 1000);
        later();
        s = review(decide(s, false), corrected);
        expect(stockBalances(s)[cup()]).toBe(corrected);
        expect(mermas(s)).toEqual(cierre(20 - corrected));
      });

      it(`de ${counted} a ${corrected}, rechazando el daño después de revisar: merma de ${20 - corrected}`, () => {
        let s = close(report(ready(v5)).state, counted, 1000);
        later();
        s = decide(review(s, corrected), false);
        expect(stockBalances(s)[cup()]).toBe(corrected);
        expect(mermas(s)).toEqual(cierre(20 - corrected));
      });
    }
  });

// Estado guardado por la versión anterior (main 996f93b), con sus movimientos: 20 vasos, 4
// reportados y pendientes, y el cierre ya contado (16, 18 o 20) y enviado con $1.000 de menos.
// Sin v5 ese conteo ya ajustó el inventario al cerrar (v4_employee_count). Lo genera el script de
// `tests/fixtures/cierre-version-anterior.md`.
const legacy = JSON.parse(
  readFileSync(new URL('./fixtures/cierre-version-anterior.json', import.meta.url), 'utf8'),
) as { states: Record<string, State> };

for (const v5 of [false, true])
  for (const cups of [16, 18, 20]) {
    const start = () => structuredClone(legacy.states[`${v5 ? 'v5' : 'v4'}-${cups}`]);
    describe(`cierre contado con la versión anterior · ${v5 ? 'inventario v5' : 'sin v5'} · ${cups} contados`, () => {
      beforeEach(later);

      it('se revisa el cierre y después se aprueba el daño: una sola merma de 4', () => {
        const s = decide(review(start()), true);
        expect(stockBalances(s)[cup()]).toBe(cups);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('se aprueba el daño y después se revisa el cierre: una sola merma de 4', () => {
        const s = review(decide(start(), true));
        expect(stockBalances(s)[cup()]).toBe(cups);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it(`se revisa el cierre y después se rechaza el daño: merma de ${20 - cups}`, () => {
        const s = decide(review(start()), false);
        expect(stockBalances(s)[cup()]).toBe(cups);
        expect(mermas(s)).toEqual(cierre(20 - cups));
      });

      it(`se rechaza el daño y después se revisa el cierre: merma de ${20 - cups}`, () => {
        const s = review(decide(start(), false));
        expect(stockBalances(s)[cup()]).toBe(cups);
        expect(mermas(s)).toEqual(cierre(20 - cups));
      });

      for (const { counted, corrected } of corrections.filter((item) => item.counted === cups)) {
        it(`el admin corrige de ${counted} a ${corrected} y el daño se rechaza antes: merma de ${20 - corrected}`, () => {
          const s = review(decide(start(), false), corrected);
          expect(stockBalances(s)[cup()]).toBe(corrected);
          expect(mermas(s)).toEqual(cierre(20 - corrected));
        });

        it(`el admin corrige de ${counted} a ${corrected} y el daño se rechaza después: merma de ${20 - corrected}`, () => {
          const s = decide(review(start(), corrected), false);
          expect(stockBalances(s)[cup()]).toBe(corrected);
          expect(mermas(s)).toEqual(cierre(20 - corrected));
        });
      }
    });
  }

for (const v5 of [false, true])
  describe(`apertura omitida con un daño pendiente · ${v5 ? 'inventario v5' : 'sin v5'}`, () => {
    it('sin conteo no hay faltante comprobado: al rechazar, el inventario sigue en 20 y no hay merma', () => {
      let s = report(
        ready(v5, (state) => {
          state.settings[0].skipOpeningCount = true;
        }),
      ).state;
      s = run(s, 'count', { kind: 'opening', shiftId: ids.shift, skip: true }).state;
      const opening = s.counts.find((c) => c.id === s.shifts[0].openingCountId);
      expect(opening?.explainedDamage).toBeUndefined();
      later();
      s = decide(s, false);
      expect(stockBalances(s)[cup()]).toBe(20);
      expect(mermas(s)).toEqual([]);
    });
  });
