import { expect, it } from 'vitest';
import { closingPreview, countArticles } from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { State } from '../src/domain/types.ts';
import { admin, fixture, ids, order, other, run } from './support/fixture.ts';

// Tres huecos de plata encontrados en el mapa del núcleo (14-dic).

function ready() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  return state;
}

function closeWithCash(state: State, cash: (expected: number) => number) {
  const preview = closingPreview(state, ids.shift);
  return run(state, 'count', {
    kind: 'closing',
    shiftId: ids.shift,
    cash: cash(preview.expectedCash),
    retained: cash(preview.expectedCash),
    payments: preview.expectedPayments,
    preview,
    items: Object.fromEntries(
      countArticles(state, 'closing', state.shifts[0]).map((a) => [
        a.id,
        Math.max(0, preview.expectedItems[a.id] ?? 0),
      ]),
    ),
  }).state;
}

const cashLosses = (state: State) => state.requests.filter((r) => r.merma?.article === 'cash');

it('Hueco 1: «Cambiar medio de pago» en la revisión del cierre queda pendiente de otro admin', () => {
  const created = order(ready());
  let state = run(created.state, 'pay', { orderId: created.order.id, deliver: true }).state;
  const total = state.orders[0].total;
  // El cliente pagó por transferencia, pero quedó como efectivo: el conteo sale corto en ese valor.
  state = closeWithCash(state, (expected) => expected - total);
  const correction = {
    kind: 'payment',
    orderId: created.order.id,
    method: 'transfer',
    accountId: ids.location,
    verified: true,
    notes: 'El cliente pagó por transferencia',
  };
  const staged = run(
    state,
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: true,
      notes: 'Era transferencia',
      corrections: [correction],
    },
    other,
  );
  expect(staged.result.message).toBe('Enviado a otro admin. El cierre se confirma cuando lo apruebe.');
  expect(staged.state.shifts[0].closingReview?.status).toBe('pending');
  expect(staged.state.payments.find((p) => p.orderId === created.order.id)?.method ?? 'cash').toBe('cash');
  // Quien propuso no lo aprueba; otro admin sí.
  const proposalId = staged.state.shifts[0].v4Reviews!.at(-1)!.id;
  const resolve = {
    action: 'closing_resolve',
    shiftId: ids.shift,
    proposalId,
    approve: true,
    notes: 'Visto',
  };
  expect(() => run(staged.state, 'v4', resolve, other)).toThrow(/Otro administrador/);
  const approved = run(staged.state, 'v4', resolve, admin).state;
  expect(approved.shifts[0].closingReview?.status).toBe('approved');
  expect(approved.payments.find((p) => p.orderId === created.order.id)?.method).toBe('transfer');
  expect(cashLosses(approved)).toHaveLength(0);
});
