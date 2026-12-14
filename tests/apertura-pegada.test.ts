import { expect, it } from 'vitest';
import { stockBalances } from '../src/domain/engine.ts';
import { globalArticles, machines } from '../src/domain/v5-inventory.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, order, other, run } from './support/fixture.ts';

// Caso del 11-dic: arqueo programado para la apertura, el cajero cuenta dos veces con
// diferencia y otro administrador aprueba el arqueo en Revisiones.
function openingAuditApproved(beforeApproval = (state: State) => state) {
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
  state = beforeApproval(count(count(state, cashier), cashier));
  const requestId = state.requests.find((request) => request.status === 'pending')!.id;
  const approval = run(
    state,
    'resolve_request',
    { requestId, approve: true, notes: 'Arqueo revisado' },
    other,
  );
  return { state: approval.state, shiftId, message: approval.result.message };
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

// Pedido de Cristian en el PR #48: si hay un segundo arqueo programado, terminar la revisión
// de la apertura lo activa y las ventas siguen en pausa hasta presentarlo, como hacía
// "Autorizar apertura".
const scheduleSecondAudit = (state: State) =>
  run(state, 'start_audit', { when: 'next_opening', scope: 'custom', cash: true, items: ['coronita'] }, admin)
    .state;

// La caja presenta el segundo arqueo y otro administrador lo aprueba en Revisiones; hasta
// entonces las ventas siguen en pausa, igual que hoy después de "Autorizar apertura".
function completeSecondAudit(state: State, shiftId: string) {
  const audit = state.settings[0].auditRequest!;
  expect(audit).toMatchObject({ moment: 'next_opening', shiftId });
  const counted = run(
    state,
    'v4',
    { action: 'submit_audit', auditId: audit.id, shiftId, attempt: 1, items: { coronita: 5 }, cash: 21000 },
    cashier,
  ).state;
  expect(() => order(counted)).toThrow(/pausa/);
  const requestId = counted.requests.find((request) => request.status === 'pending')!.id;
  const approved = run(
    counted,
    'resolve_request',
    { requestId, approve: true, notes: 'Segundo arqueo' },
    other,
  ).state;
  expect(shiftOf(approved, shiftId).blindOpening?.status).toBe('reviewed');
  expect(() => order(approved)).not.toThrow();
}

// Arqueo global de apertura del flujo anterior (v5), aprobado por otro administrador.
function globalOpeningApproved() {
  const initial = fixture();
  initial.settings[0].v4Enabled = true;
  initial.shifts = [];
  const scheduled = run(
    initial,
    'start_audit',
    { when: 'next_opening', mode: 'full', global: true },
    admin,
  ).state;
  const requested = run(scheduled, 'request_shift', {}, cashier);
  const shiftId = requested.result.referenceId!;
  let state = run(requested.state, 'authorize_shift', { shiftId, base: 20000 }, other).state;
  const payload = {
    action: 'global_count',
    shiftId,
    cash: 21000,
    items: Object.fromEntries(
      globalArticles(state)
        .filter((article) => !article.id.startsWith('liquid:'))
        .map((article) => [article.id, article.id === 'coronita' ? 5 : 0]),
    ),
    machineLevels: Object.fromEntries(machines(state).map((machine) => [machine.id, 0.5])),
  };
  state = run(state, 'v4', payload, cashier).state;
  state = run(state, 'v4', payload, cashier).state;
  const requestId = shiftOf(state, shiftId).v5GlobalRequestId;
  state = run(
    state,
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Global revisado' },
    other,
  ).state;
  return { state, shiftId };
}

it('PR #48 arqueo global anterior + segundo arqueo: "Terminar revisión" activa el segundo y pausa las ventas', () => {
  const { state: approved, shiftId } = globalOpeningApproved();
  expect(shiftOf(approved, shiftId).blindOpening).toMatchObject({ status: 'review', reviewReason: 'audit' });
  const state = scheduleSecondAudit(approved);
  expect(state.settings[0].nextOpeningAudit).toBeTruthy();

  // Así lo hace hoy "Autorizar apertura".
  const authorized = run(
    state,
    'review_blind_opening',
    { action: 'authorize', shiftId, notes: 'Abrir' },
    admin,
  ).state;
  expect(shiftOf(authorized, shiftId).blindOpening?.status).toBe('audit');
  expect(authorized.settings[0].nextOpeningAudit).toBeUndefined();
  expect(() => order(authorized)).toThrow(/arqueo en curso/);

  const done = run(
    state,
    'review_blind_opening',
    { action: 'finish_review', shiftId, notes: 'El arqueo global ya resolvió la apertura' },
    admin,
  );
  expect(done.result.message).toMatch(/arqueo programado/);
  expect(done.result.message).toMatch(/hasta que la caja lo presente y un administrador lo apruebe/);
  expect(shiftOf(done.state, shiftId).blindOpening?.status).toBe('audit');
  expect(shiftOf(done.state, shiftId).base).toBe(shiftOf(authorized, shiftId).base);
  expect(done.state.settings[0].nextOpeningAudit).toBeUndefined();
  expect(() => order(done.state)).toThrow(/arqueo en curso/);

  completeSecondAudit(done.state, shiftId);
});

it('PR #48 E1-01 + segundo arqueo: aprobar el primero en Revisiones activa el segundo y pausa las ventas', () => {
  const { state, shiftId, message } = openingAuditApproved(scheduleSecondAudit);
  expect(message).toMatch(/hasta que la caja lo presente y un administrador lo apruebe/);
  const shift = shiftOf(state, shiftId);
  expect(shift.operationsReview?.countResolutions).toBeTruthy();
  expect(shift.blindOpening?.status).toBe('audit');
  expect(state.settings[0].nextOpeningAudit).toBeUndefined();
  expect(() => order(state)).toThrow(/arqueo en curso/);

  completeSecondAudit(state, shiftId);
});

it('PR #48 con el turno cerrado, el segundo arqueo queda para la próxima apertura', () => {
  const { state: approved, shiftId } = globalOpeningApproved();
  const state = scheduleSecondAudit(approved);
  shiftOf(state, shiftId).status = 'closed';
  const done = run(
    state,
    'review_blind_opening',
    { action: 'finish_review', shiftId, notes: 'Turno cerrado' },
    admin,
  ).state;
  expect(shiftOf(done, shiftId).blindOpening?.status).toBe('reviewed');
  expect(done.settings[0].nextOpeningAudit).toBeTruthy();
});
