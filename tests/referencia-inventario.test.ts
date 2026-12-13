import { expect, it } from 'vitest';
import { globalArticles, machines, inventoryReferenceEffects } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, other, run } from './support/fixture.ts';

// E1-04: el 10-dic se marcó sin querer "Elegir este arqueo como nueva referencia" al aprobar un
// arqueo global. Ahora aprobar un arqueo solo ajusta el inventario, y cambiar la referencia es una
// propuesta aparte en Configuración que aprueba otro administrador.
function approvedGlobalCount() {
  let state: State = fixture();
  state.settings[0].v4Enabled = true;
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
  state = run(state, 'v4', payload, cashier).state;
  state = run(state, 'v4', payload, cashier).state;
  const requestId = state.shifts[0].v5GlobalRequestId!;
  const countId = state.requests.find((request) => request.id === requestId)!.referenceId!;
  state = run(
    state,
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Físico' },
    admin,
  ).state;
  return { state, countId };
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
