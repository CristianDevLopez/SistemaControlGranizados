import { beforeEach, describe, expect, it } from 'vitest';
import { applyCommand, stockBalances, visibleClosingPreview } from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// Principio 3: lo pendiente explica, nunca bloquea. Un daño pendiente cuenta como explicado en el
// conteo; si se aprueba queda solo como pérdida reportada y si se rechaza pasa a merma del turno.
// Antes, un daño aprobado después del conteo se descontaba dos veces (inventario y merma).

// La hora en que el servidor recibe las decisiones del admin (para probar lo que llega después).
let clock = NOW;
beforeEach(() => {
  clock = NOW;
});
const step = (s: State, type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) =>
  applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );

const size = () => fixture().sizes[0].id;
const cup = () => `cup:${size()}`;

for (const v5 of [false, true])
  for (const short of [0, 1000]) {
    describe(`daños pendientes en el cierre${v5 ? ' · inventario v5' : ''}${short ? ' · falta plata y lo revisa un admin' : ''}`, () => {
      function ready() {
        const state = fixture();
        state.settings[0].v4Enabled = true;
        state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
        if (v5) state.settings[0].v5 = { ...(state.settings[0].v5 ?? {}), activatedAt: NOW } as never;
        // Hay un paquete cerrado en bodega y el turno lo abre: 20 vasos sueltos.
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
      // Igual que la pantalla del cajero: conteo a ciegas, segundo conteo si no cuadra y entrega.
      let recounted = false;
      function close(state: State, cups: number) {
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
            ...Object.fromEntries(
              Object.entries(preview.expectedItems).map(([id, n]) => [id, Math.max(0, n)]),
            ),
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
        if (s.shifts[0].closingReview?.automatic) return s;
        return run(s, 'submit_closing', {
          shiftId: ids.shift,
          countId: s.shifts[0].closingCountId,
          retained: preview.expectedCash - short,
          sent: 0,
          verified: true,
          cashTotal: 0,
          transferTotal: 0,
        }).state;
      }
      function review(state: State) {
        if (short) expect(state.shifts[0].closingReview?.automatic).toBeFalsy(); // falta plata: no se aprueba solo
        if (state.shifts[0].closingReview?.automatic) return state; // cuadró y se aprobó solo
        const staged = step(
          state,
          'v4',
          { action: 'closing_proposal', shiftId: ids.shift, adjust: true, notes: 'Revisado' },
          other,
        );
        const last = staged.state.shifts[0].v4Reviews!.at(-1)!;
        if (last.status !== 'pending') return staged.state;
        return step(
          staged.state,
          'v4',
          {
            action: 'closing_resolve',
            shiftId: ids.shift,
            proposalId: last.id,
            approve: true,
            notes: 'Visto',
          },
          admin,
        ).state;
      }
      // Se rompen 4 vasos y quedan 16.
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
      const decide = (state: State, id: string, approve: boolean) =>
        step(state, 'resolve_request', { requestId: id, approve }, admin).state;
      const mermas = (state: State) =>
        state.requests
          .filter((r) => r.merma?.article === cup() && !r.merma.superseded)
          .map((r) => `${r.merma!.type}:${r.merma!.quantity}`)
          .sort();
      const closingCount = (state: State) =>
        state.counts.find((c) => c.id === state.shifts[0].closingCountId)!;

      it('aprobado antes de contar: queda como estaba (16 vasos, solo pérdida reportada)', () => {
        const r = report(ready());
        let s = decide(r.state, r.result.referenceId!, true);
        s = review(close(s, 16));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('pendiente al contar: el conteo lo da por explicado y no pide segundo conteo', () => {
        const r = report(ready());
        const s = close(r.state, 16);
        expect(recounted).toBe(short > 0);
        expect(closingCount(s).expectedItems![cup()]).toBe(16);
        expect(closingCount(s).differences![cup()]).toBe(0);
        expect(closingCount(s).explainedDamage).toEqual({ [r.result.referenceId!]: { [cup()]: 4 } });
      });

      it('aprobado entre el conteo y la revisión: se descuenta una sola vez', () => {
        const r = report(ready());
        let s = close(r.state, 16);
        s = review(decide(s, r.result.referenceId!, true));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('aprobado después de revisar el cierre: se descuenta una sola vez', () => {
        const r = report(ready());
        let s = review(close(r.state, 16));
        expect(mermas(s)).toEqual([]);
        s = decide(s, r.result.referenceId!, true);
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('rechazado entre el conteo y la revisión: pasa a merma del turno una sola vez', () => {
        const r = report(ready());
        let s = close(r.state, 16);
        s = review(decide(s, r.result.referenceId!, false));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Cierre:4']);
      });

      it('rechazado después de revisar el cierre: pasa a merma del turno una sola vez', () => {
        const r = report(ready());
        let s = review(close(r.state, 16));
        s = decide(s, r.result.referenceId!, false);
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Cierre:4']);
        expect(
          s.requests.find((x) => x.merma?.article === cup() && !x.merma.superseded)!.merma!.shiftId,
        ).toBe(ids.shift);
      });

      it('cierre contado antes del arreglo y daño aprobado después: se descuenta una sola vez', () => {
        const r = report(ready());
        let s = close(r.state, 16);
        if (s.shifts[0].closingReview?.automatic) return; // solo aplica a cierres que esperan revisión
        // Así quedaba guardado un conteo antes del arreglo: esperaba 20 y marcaba faltante de 4.
        const count = closingCount(s);
        delete count.explainedDamage;
        count.expectedItems![cup()] = 20;
        count.differences![cup()] = -4;
        clock = new Date(Date.parse(NOW) + 3600e3).toISOString(); // el admin aprueba una hora después
        s = review(decide(s, r.result.referenceId!, true));
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Reportadas:4']);
      });

      it('rechazado antes de contar: es un faltante normal del cierre', () => {
        const r = report(ready());
        let s = decide(r.state, r.result.referenceId!, false);
        s = close(s, 16);
        expect(recounted).toBe(true);
        expect(closingCount(s).differences![cup()]).toBe(-4);
        s = review(s);
        expect(stockBalances(s)[cup()]).toBe(16);
        expect(mermas(s)).toEqual(['Cierre:4']);
      });
    });
  }
