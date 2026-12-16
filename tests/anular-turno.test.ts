import { expect, it } from 'vitest';
import { blindCountArticles, stockBalances } from '../src/domain/engine.ts';
import { effectiveCounts } from '../src/domain/effective-counts.ts';
import { shiftReviewPending } from '../src/domain/closing-archive.ts';
import type { State, Transfer } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, order, run } from './support/fixture.ts';

// Un admin anula un turno pedido o abierto por error, sin otro admin y sin resolver su conteo de apertura.

function items(state: State) {
  const balances = stockBalances(state);
  return Object.fromEntries(blindCountArticles(state).map(({ id }) => [id, balances[id] ?? 0]));
}

function requested() {
  const initial = fixture();
  initial.shifts = [];
  const result = run(initial, 'request_shift');
  return { state: result.state, id: result.result.referenceId! };
}

const cancel = (state: State, shiftId: string, actor = admin, notes: unknown = 'Lo pidió otra persona') =>
  run(state, 'v4', { action: 'cancel_shift', shiftId, notes }, actor);

it('un admin solo anula una solicitud de turno y se puede pedir otra de una vez', () => {
  const { state, id } = requested();
  expect(state.shifts[0].status).toBe('requested');
  const cancelled = cancel(state, id);
  expect(cancelled.result.message).toBe('Turno anulado. Ya se puede abrir otro turno.');
  expect(cancelled.state.shifts[0]).toMatchObject({
    status: 'rejected',
    rejectionNotes: 'Turno anulado: Lo pidió otra persona',
    cancellation: { by: admin.id, notes: 'Lo pidió otra persona', wasOpen: false, countIds: [] },
  });
  expect(shiftReviewPending(cancelled.state.shifts[0])).toBe(false);
  const again = run(cancelled.state, 'request_shift');
  expect(again.state.shifts.at(-1)?.status).toBe('requested');
});

it('anula un turno autorizado sin conteo y la devolución de efectivo pasa al siguiente turno', () => {
  const { state: base, id } = requested();
  base.transfers.push({
    id: 'devolucion',
    amount: 5000,
    status: 'cancelled',
    cancellation: { returnTo: 'next_opening' },
  } as unknown as Transfer);
  const open = run(base, 'authorize_shift', { shiftId: id, base: 0 }, admin).state;
  expect(open.shifts[0].status).toBe('open');
  expect(open.transfers[0].cancellation?.appliedToShiftId).toBe(id);
  const cancelled = cancel(open, id).state;
  expect(cancelled.shifts[0]).toMatchObject({ status: 'rejected', cancellation: { wasOpen: true } });
  expect(cancelled.transfers[0].cancellation?.appliedToShiftId).toBeUndefined();
  const next = run(cancelled, 'request_shift');
  const nextId = next.result.referenceId!;
  const authorized = run(next.state, 'authorize_shift', { shiftId: nextId, base: 0 }, admin).state;
  expect(authorized.transfers[0].cancellation?.appliedToShiftId).toBe(nextId);
});

it('anula un turno con el conteo de apertura enviado, sin aprobarlo ni rechazarlo', () => {
  const { state: base, id } = requested();
  let state = run(base, 'authorize_shift', { shiftId: id, base: 0 }, admin).state;
  const counted = items(state);
  state = run(state, 'submit_blind_count', {
    kind: 'opening',
    shiftId: id,
    attempt: 1,
    cash: 5000,
    items: counted,
  }).state;
  state = run(state, 'submit_blind_count', {
    kind: 'opening',
    shiftId: id,
    attempt: 2,
    cash: 5000,
    items: counted,
  }).state;
  const countIds = state.counts.filter((count) => count.shiftId === id).map((count) => count.id);
  expect(countIds.length).toBeGreaterThan(0);
  expect(shiftReviewPending(state.shifts[0])).toBe(true);
  const reading = state.counts.find((count) => count.id === countIds[0])!;
  reading.morningReadings = { tanks: [], openBagLevels: {} };
  const cancelled = cancel(state, id).state;
  expect(cancelled.shifts[0]).toMatchObject({ status: 'rejected', cancellation: { countIds } });
  expect(shiftReviewPending(cancelled.shifts[0])).toBe(false);
  expect(effectiveCounts(cancelled).some((count) => count.shiftId === id)).toBe(false);
  expect(cancelled.counts).toEqual(state.counts);
  expect(() =>
    run(cancelled, 'review_blind_opening', { shiftId: id, action: 'request_audit' }, admin),
  ).toThrow();
  expect(run(cancelled, 'request_shift').state.shifts.at(-1)?.status).toBe('requested');
});

it('no anula un turno con ventas, ni lo hace quien no es admin, ni sin motivo', () => {
  const sold = order(fixture()).state;
  expect(() => cancel(sold, ids.shift)).toThrow(/ya tiene ventas, gastos o movimientos/);
  const { state, id } = requested();
  expect(() => cancel(state, id, cashier)).toThrow();
  expect(() => cancel(state, id, admin, '')).toThrow(/motivo/);
});
