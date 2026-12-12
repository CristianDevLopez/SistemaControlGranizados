import { expect, it } from 'vitest';
import { stockBalances } from '../src/domain/engine.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, order, other, run } from './support/fixture.ts';

// Caso del 11-dic: arqueo programado para la apertura, el cajero cuenta dos veces con
// diferencia y otro administrador aprueba el arqueo en Revisiones.
function openingAuditApproved() {
  const initial = fixture();
  initial.shifts = [];
  const scheduled = run(
    initial,
    'start_audit',
    { when: 'next_opening', scope: 'custom', shiftId: ids.shift, cash: true, items: ['coronita'] },
    admin,
  ).state;
  const requested = run(scheduled, 'request_shift', {}, cashier);
  const shiftId = requested.result.referenceId!;
  let state = run(requested.state, 'authorize_shift', { shiftId, base: 20000 }, other).state;
  const count = (current: State, actor: Actor) => {
    const audit = current.settings[0].auditRequest!;
    return run(
      current,
      'v4',
      {
        action: 'submit_audit',
        auditId: audit.id,
        shiftId: audit.shiftId,
        attempt: audit.attempts?.length ? 2 : 1,
        items: { coronita: 5 },
        cash: 21000,
      },
      actor,
    ).state;
  };
  state = count(count(state, cashier), cashier);
  const requestId = state.requests.at(-1)!.id;
  state = run(state, 'resolve_request', { requestId, approve: true, notes: 'Arqueo revisado' }, other).state;
  return { state, shiftId };
}

const shiftOf = (state: State, id: string) => state.shifts.find((shift) => shift.id === id)!;

it('E1-01 aprobar el arqueo de apertura aprueba la apertura sin pasar por "Autorizar apertura"', () => {
  const { state, shiftId } = openingAuditApproved();
  const shift = shiftOf(state, shiftId);
  expect(shift.blindOpening).toMatchObject({ status: 'reviewed', review: { by: other.id } });
  expect(shift.openingAuthorization).toMatchObject({ mode: 'admin', reason: 'audit', by: other.id });
  expect(shift.base).toBe(21000);
  expect(stockBalances(state).coronita).toBe(5);
  expect(() => order(state)).not.toThrow();
  expect(() =>
    run(state, 'review_blind_opening', { action: 'authorize', shiftId, notes: 'Otra vez' }, admin),
  ).toThrow(/no está en revisión/);
});

// Así quedó guardado el turno del 11-dic con la versión anterior: el arqueo aprobado y la
// apertura en "authorized", sin ningún botón que la termine.
function stuckLikeDecember11() {
  const { state, shiftId } = openingAuditApproved();
  const shift = shiftOf(state, shiftId);
  shift.blindOpening = { ...shift.blindOpening!, status: 'authorized' };
  delete shift.blindOpening.review;
  shift.openingAuthorization = { ...shift.openingAuthorization!, reason: 'audit' };
  return { state, shiftId };
}

it('E1-02 "Terminar revisión de apertura" destraba la apertura del 11-dic sin mover inventario ni plata', () => {
  const { state, shiftId } = stuckLikeDecember11();
  const before = { stock: state.stock.length, base: shiftOf(state, shiftId).base };
  expect(() =>
    run(state, 'review_blind_opening', { action: 'authorize', shiftId, notes: 'x' }, admin),
  ).toThrow(/ya fue autorizada/);
  expect(() => run(state, 'review_blind_opening', { action: 'finish_review', shiftId }, admin)).toThrow(
    /nota/,
  );
  const done = run(
    state,
    'review_blind_opening',
    { action: 'finish_review', shiftId, notes: 'El arqueo ya resolvió la apertura' },
    admin,
  );
  expect(done.result.message).toMatch(/No se movió inventario ni plata/);
  const shift = shiftOf(done.state, shiftId);
  expect(shift.blindOpening).toMatchObject({ status: 'reviewed', review: { by: admin.id } });
  expect(done.state.stock).toHaveLength(before.stock);
  expect(shift.base).toBe(before.base);
});

it('E1-02 también termina la revisión con el turno ya cerrado', () => {
  const { state, shiftId } = stuckLikeDecember11();
  shiftOf(state, shiftId).status = 'closed';
  const done = run(
    state,
    'review_blind_opening',
    { action: 'finish_review', shiftId, notes: 'Turno cerrado; el arqueo ya resolvió la apertura' },
    admin,
  );
  expect(shiftOf(done.state, shiftId).blindOpening?.status).toBe('reviewed');
});

it('E1-02 no sirve para una apertura que ningún arqueo aprobado resolvió, ni la usa el cajero del turno', () => {
  const { state, shiftId } = stuckLikeDecember11();
  const unresolved = structuredClone(state);
  delete shiftOf(unresolved, shiftId).operationsReview!.countResolutions;
  expect(() =>
    run(unresolved, 'review_blind_opening', { action: 'finish_review', shiftId, notes: 'Nota' }, admin),
  ).toThrow(/no tiene un arqueo aprobado/);
  const own = structuredClone(state);
  shiftOf(own, shiftId).cashierId = admin.id;
  expect(() =>
    run(own, 'review_blind_opening', { action: 'finish_review', shiftId, notes: 'Nota' }, admin),
  ).toThrow(/Otro administrador/);
});
