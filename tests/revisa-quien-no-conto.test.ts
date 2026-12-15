import { expect, it } from 'vitest';
import { auditCanReview } from '../src/domain/operational-audit.ts';
import { reviewInbox } from '../src/domain/review-inbox.ts';
import { adminRequests } from '../src/domain/requests.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, other, run } from './support/fixture.ts';

// E1-03: quien programó un arqueo puede revisarlo si lo contó otra persona. Solo se bloquea a
// quien contó en ese arqueo.
function scheduled(by: Actor) {
  return run(
    fixture(),
    'start_audit',
    { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: ['coronita'] },
    by,
  ).state;
}
function counted(state: State, by: Actor) {
  const audit = state.settings[0].auditRequest!;
  return run(
    state,
    'v4',
    { action: 'submit_audit', auditId: audit.id, shiftId: audit.shiftId, attempt: 1, items: { coronita: 0 } },
    by,
  ).state;
}
const decision = (state: State) => ({
  requestId: state.requests.find((r) => r.type === 'difference')!.id,
  approve: true,
  notes: 'Conteo verificado',
  adjustInventory: false,
});
const assignees = (state: State, actor: Actor) =>
  reviewInbox(state, actor, [admin, other], adminRequests(state))
    .actionable.concat(reviewInbox(state, actor, [admin, other], adminRequests(state)).waiting)
    .find((task) => task.entry.source === 'request' && task.entry.item.type === 'difference')?.assignees;

it('E1-03 Gallo programa, el cajero cuenta: Gallo puede aprobar y Revisiones dice que le toca', () => {
  const state = counted(scheduled(admin), cashier);
  const count = state.counts.at(-1)!;
  expect(count).toMatchObject({ requestedBy: admin.id, by: cashier.id });
  expect(auditCanReview(state, admin.id, count)).toBe(true);
  expect(assignees(state, other)).toEqual(expect.arrayContaining([admin.id, other.id]));
  const approved = run(state, 'resolve_request', decision(state), admin).state;
  expect(approved.requests.find((r) => r.type === 'difference')?.status).toBe('approved');
});

it('E1-03 si Gallo programa y también cuenta, no puede aprobar y le toca a otro admin', () => {
  const state = counted(scheduled(admin), admin);
  expect(auditCanReview(state, admin.id, state.counts.at(-1)!)).toBe(false);
  expect(assignees(state, other)).toEqual([other.id]);
  expect(() => run(state, 'resolve_request', decision(state), admin)).toThrow(/distinto de quien contó/);
  expect(run(state, 'resolve_request', decision(state), other).state.requests.at(-1)?.status).toBe(
    'approved',
  );
});
