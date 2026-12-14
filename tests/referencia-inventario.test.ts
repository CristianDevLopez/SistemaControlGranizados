import { expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { globalArticles, machines, inventoryReferenceEffects } from '../src/domain/v5-inventory.ts';
import type { Actor, CommandType, State } from '../src/domain/types.ts';
import { admin, cashier, chooseReference, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// E1-04: el 10-dic se marcó sin querer "Elegir este arqueo como nueva referencia" al aprobar un
// arqueo global. Ahora aprobar un arqueo solo ajusta el inventario, y cambiar la referencia es una
// propuesta aparte en Configuración que aprueba otro administrador.
// PR #49 (pedido de Cristian): el servidor rechaza reference: true en las dos rutas de aprobación,
// y archive_rehearsal ya no cambia el corte.

const minutesAfter = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
function runAt(s: State, minutes: number, type: CommandType, payload: Record<string, unknown>, actor: Actor) {
  const at = minutesAfter(minutes);
  return applyCommand(s, cmd(type, payload, actor, { at, configVersion: s.settings[0].version }), actor, at);
}
const referenceOf = (s: State) => ({
  baseline: s.settings[0].rehearsalBaseline,
  countId: s.settings[0].v5?.referenceCountId,
  activatedAt: s.settings[0].v5?.activatedAt,
});

// Ruta global_review: arqueo global del flujo v5, contado dos veces por la caja.
function pendingGlobalCount(state: State, minutes = 0) {
  const payload = {
    action: 'global_count',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(
      globalArticles(state)
        .filter((article) => !article.id.startsWith('liquid:'))
        .map((article) => [article.id, 0]),
    ),
    machineLevels: Object.fromEntries(machines(state).map((machine) => [machine.id, 0.5])),
  };
  state = runAt(state, minutes, 'v4', payload, cashier).state;
  // Si el primer conteo cuadra, ya queda para revisión; si no, la caja cuenta otra vez.
  if (!state.shifts[0].v5GlobalRequestId) state = runAt(state, minutes + 1, 'v4', payload, cashier).state;
  const requestId = state.shifts[0].v5GlobalRequestId!;
  const countId = state.requests.find((request) => request.id === requestId)!.referenceId!;
  return { state, requestId, countId };
}

// Ruta resolve_request: arqueo global operativo programado por un admin.
function pendingOperationalGlobal(state: State, minutes = 0) {
  state = runAt(
    state,
    minutes,
    'start_audit',
    { when: 'in_shift', scope: 'global', shiftId: ids.shift, cash: false, items: ['coronita'] },
    admin,
  ).state;
  const audit = state.settings[0].auditRequest!;
  state = runAt(
    state,
    minutes + 1,
    'v4',
    {
      action: 'submit_audit',
      auditId: audit.id,
      shiftId: audit.shiftId,
      attempt: 1,
      cash: 20000,
      items: Object.fromEntries(audit.items.map((key) => [key, 0])),
      machineLevels: Object.fromEntries(machines(state).map((machine) => [machine.id, 0.5])),
      openBagLevels: Object.fromEntries(state.flavors.map((flavor) => [flavor.id, 0])),
    },
    cashier,
  ).state;
  const request = state.requests.find((item) => item.status === 'pending')!;
  return { state, requestId: request.id, countId: request.referenceId! };
}

function v4Fixture() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  return state;
}

function approvedGlobalCount() {
  const pending = pendingGlobalCount(v4Fixture());
  const state = run(
    pending.state,
    'v4',
    { action: 'global_review', requestId: pending.requestId, approve: true, notes: 'Físico' },
    admin,
  ).state;
  return { state, countId: pending.countId };
}

it('E1-04 elegir la referencia de inventario es una propuesta que aprueba otro administrador', () => {
  const { state, countId } = approvedGlobalCount();
  expect(state.settings[0].v5?.referenceCountId).toBeUndefined();

  const proposal = run(state, 'v4', { action: 'inventory_reference', countId }, admin);
  expect(proposal.state.settings[0].v5?.referenceCountId).toBeUndefined();
  expect(proposal.state.settings[0].rehearsalBaseline).toBeUndefined();
  const request = proposal.state.requests.find((item) => item.id === proposal.result.referenceId)!;
  expect(request).toMatchObject({ type: 'change', status: 'pending' });
  expect(request.change).toMatchObject({
    label: 'Referencia de inventario',
    before: { 'Arqueo de referencia': 'Sin referencia' },
    after: { 'Qué reinicia': inventoryReferenceEffects },
  });

  const decision = { requestId: request.id, approve: true };
  expect(() => run(proposal.state, 'resolve_change', decision, admin)).toThrow(/Otro administrador/);
  const approved = run(proposal.state, 'resolve_change', decision, other).state;
  expect(approved.settings[0].v5).toMatchObject({ referenceCountId: countId });
  expect(approved.settings[0].v5?.activatedAt).toBeTruthy();
  expect(approved.settings[0].rehearsalBaseline).toBeTruthy();
});

it('E1-04 rechazar la propuesta deja la referencia como estaba', () => {
  const { state, countId } = approvedGlobalCount();
  const proposal = run(state, 'v4', { action: 'inventory_reference', countId }, admin);
  const rejected = run(
    proposal.state,
    'resolve_change',
    { requestId: proposal.result.referenceId, approve: false, notes: 'No era la idea' },
    other,
  ).state;
  expect(rejected.settings[0].v5?.referenceCountId).toBeUndefined();
  expect(rejected.settings[0].rehearsalBaseline).toBeUndefined();
});

it('PR #49 global_review rechaza reference: true y aprobar con o sin ajuste conserva la referencia', () => {
  // Referencia actual: el primer arqueo global del turno, elegido por Configuración.
  const { state: approvedFirst, countId } = approvedGlobalCount();
  const referenced = chooseReference(approvedFirst, countId);
  const before = referenceOf(referenced);
  expect(before.countId).toBe(countId);

  const { state, requestId } = pendingGlobalCount(referenced, 10);
  const decision = { action: 'global_review', requestId, approve: true, notes: 'Físico' };
  for (const adjustInventory of [true, false]) {
    expect(() => run(state, 'v4', { ...decision, adjustInventory, reference: true }, admin)).toThrow(
      /Configuración › Inventario/,
    );
    const approved = run(state, 'v4', { ...decision, adjustInventory }, admin);
    expect(approved.result.message).toMatch(/^Arqueo aprobado/);
    expect(approved.state.requests.find((item) => item.id === requestId)?.status).toBe('approved');
    expect(referenceOf(approved.state)).toEqual(before);
  }
});

it('PR #49 resolve_request rechaza reference: true y aprobar con o sin ajuste conserva la referencia', () => {
  // Referencia actual: un arqueo global del flujo v5, elegido por Configuración.
  const { state: approvedFirst, countId } = approvedGlobalCount();
  const referenced = chooseReference(approvedFirst, countId);
  const before = referenceOf(referenced);
  expect(before.countId).toBe(countId);

  const { state, requestId } = pendingOperationalGlobal(referenced, 10);
  const decision = { requestId, approve: true, notes: 'Físico' };
  for (const adjustInventory of [true, false]) {
    expect(() =>
      run(state, 'resolve_request', { ...decision, adjustInventory, reference: true }, other),
    ).toThrow(/Configuración › Inventario/);
    const approved = run(state, 'resolve_request', { ...decision, adjustInventory }, other).state;
    expect(approved.requests.find((item) => item.id === requestId)?.status).toBe('approved');
    expect(referenceOf(approved)).toEqual(before);
  }
});

it('PR #49 archive_rehearsal ya no cambia el corte, ni antes de la primera activación', () => {
  const { state, countId } = approvedGlobalCount();
  expect(state.settings[0].v5?.activatedAt).toBeUndefined();
  expect(() => run(state, 'archive_rehearsal', { countId }, admin)).toThrow(/Configuración › Inventario/);
  const referenced = chooseReference(state, countId);
  expect(() => run(referenced, 'archive_rehearsal', { countId }, admin)).toThrow(
    /Configuración › Inventario/,
  );
});
