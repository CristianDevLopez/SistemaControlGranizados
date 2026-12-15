import { expect, it } from 'vitest';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, other, run } from './support/fixture.ts';

// E1-09: quien inició un arqueo lo puede quitar mientras nadie lo haya contado. Mientras está
// activo, la caja no vende por la app.
function started(by: Actor) {
  return run(
    fixture(),
    'start_audit',
    { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: ['coronita'] },
    by,
  ).state;
}
const cancel = (state: State, by: Actor) =>
  run(state, 'start_audit', { cancelActive: true, auditId: state.settings[0].auditId }, by);

it('E1-09 quien inició el arqueo lo quita antes del conteo y no queda nada por revisar', () => {
  const before = started(admin);
  expect(before.settings[0].auditId).toBeTruthy();
  const result = cancel(before, admin);
  expect(result.result.message).toMatch(/Arqueo quitado/);
  const state = result.state;
  expect(state.settings[0].auditId).toBeUndefined();
  expect(state.settings[0].auditRequest).toBeUndefined();
  expect(state.counts).toEqual(before.counts);
  expect(state.stock).toEqual(before.stock);
  expect(state.requests).toEqual(before.requests);
  // Se puede iniciar otro arqueo enseguida.
  const again = run(
    state,
    'start_audit',
    { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: ['coronita'] },
    admin,
  ).state;
  expect(again.settings[0].auditId).toBeTruthy();
});

it('E1-09 otro admin no lo puede quitar, y el cajero tampoco', () => {
  const state = started(admin);
  expect(() => cancel(state, other)).toThrow(/Solo quien inició el arqueo/);
  expect(() => cancel(state, cashier)).toThrow();
  expect(state.settings[0].auditId).toBeTruthy();
});

it('E1-09 cuando el cajero ya contó no se puede quitar: queda en Revisiones', () => {
  const start = started(admin);
  const audit = start.settings[0].auditRequest!;
  const counted = run(
    start,
    'v4',
    { action: 'submit_audit', auditId: audit.id, shiftId: audit.shiftId, attempt: 1, items: { coronita: 0 } },
    cashier,
  ).state;
  expect(() => run(counted, 'start_audit', { cancelActive: true, auditId: audit.id }, admin)).toThrow(
    /ya fue contado/,
  );
  expect(counted.requests.some((r) => r.type === 'difference' && r.status === 'pending')).toBe(true);
});

it('E1-09 un arqueo de apertura no se quita desde aquí', () => {
  const state = started(admin);
  state.settings[0].auditRequest!.opening = true;
  expect(() => cancel(state, admin)).toThrow(/apertura/);
});
