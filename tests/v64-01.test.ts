import { expect, it } from 'vitest';
import { adminRequests, pendingSince } from '../src/domain/requests.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import type { Expense, Request, Transfer } from '../src/domain/types.ts';
import { admin, cashier, other, support, fixture, ids, run } from './support/fixture.ts';

const cutoff = '2026-12-02T05:00:00.000Z';
const before = '2026-12-01T23:59:59-05:00';
const after = '2026-12-02T00:00:01-05:00';

it('V64-01 clasifica gasto, remanente y propuesta por estado antes del corte, incluida la igualdad', () => {
  const s = fixture();
  s.settings[0].rehearsalBaseline = { at: cutoff, countId: 'referencia', by: admin.id };
  const expected: string[] = [];
  const pending: string[] = [];
  for (const at of [before, cutoff, after]) {
    const add = (kind: string, status: string, open: boolean) => {
      const id = [at, kind, status].join('/');
      if (open || at !== before) expected.push(id);
      if (open) pending.push(id);
      return id;
    };
    for (const status of ['approved', 'rejected', 'pending'] as const) {
      const expense: Expense = {
        id: add('gasto', status, status === 'pending'),
        at,
        by: admin.id,
        status,
        source: 'treasury',
        amount: 1200,
        category: 'Arriendo',
        supplier: 'Ejemplo',
        notes: 'Prueba',
      };
      s.expenses.push(expense);
      const proposal: Request = {
        id: add('propuesta', status, status === 'pending'),
        at,
        by: other.id,
        status,
        type: 'change',
        notes: 'Ejemplo',
      };
      s.requests.push(proposal);
    }
    for (const status of ['requested', 'in_transit', 'disputed', 'confirmed', 'cancelled'] as const) {
      const transfer: Transfer = {
        id: add('remanente', status, ['requested', 'in_transit', 'disputed'].includes(status)),
        at,
        by: cashier.id,
        status,
        type: 'transfer',
        recipientId: admin.id,
        from: 'cash:' + ids.shift,
        to: ids.location,
        notes: 'Prueba',
        amount: 1100,
        votes: [],
      };
      s.transfers.push(transfer);
    }
  }
  const rows = adminRequests(s).filter((e) => e.source !== 'shift');
  expect(rows.map((e) => e.item.id).sort()).toEqual(expected.sort());
  expect(
    rows
      .filter((e) => e.pending)
      .map((e) => e.item.id)
      .sort(),
  ).toEqual(pending.sort());
  expect(rows.filter((e) => e.pending && e.category === 'expenses')).toHaveLength(3);
  expect(rows.filter((e) => e.pending && e.category === 'changes')).toHaveLength(3);
  expect(rows.filter((e) => e.pending && e.category === 'shifts')).toHaveLength(9);
});

it('V64-01 calcula más de tres días por fecha civil colombiana, incluso a medianoche', () => {
  expect(pendingSince('2026-12-02T04:59:59Z', '2026-12-04')).toBeUndefined();
  expect(pendingSince('2026-12-02T04:59:59Z', '2026-12-05')).toBe('Pendiente desde 2026-12-01');
  expect(pendingSince('2026-12-02T05:00:00Z', '2026-12-05')).toBeUndefined();
});

it('V64-01 conserva el conflicto pendiente y permite responder o revisar solo con el rol correspondiente', () => {
  const s = fixture();
  s.settings[0].rehearsalBaseline = { at: cutoff, countId: 'ref', by: admin.id };
  const add = (type: Request['type'], by: string, referenceId?: string) => {
    const id = crypto.randomUUID();
    s.requests.push({ id, type, at: before, by, referenceId, status: 'pending', notes: 'Ejemplo' });
    return id;
  };
  const sync = add('sync', cashier.id);
  const answered = add('shift_explanation', admin.id, ids.shift);
  const damage = add('damage', cashier.id);
  const payment = add('payment_change', cashier.id);
  const otherSync = add('sync', other.id);
  const view = employeeView(s, cashier);
  expect(view.pendingSyncReviewIds).toEqual([sync]);
  expect(view.resolvedSyncIds).not.toContain(sync);
  expect(view.pendingSyncReviewIds).not.toContain(otherSync);
  expect(view.ownRequests?.map((i) => i.id)).toContain(damage);
  expect(view.ownPaymentChanges?.map((i) => i.id)).toContain(payment);
  expect(view.shiftReviewPrompt?.map((i) => i.id)).toContain(answered);
  expect(employeeView(s, support).shiftReviewPrompt ?? []).toHaveLength(0);
  expect(() => run(s, 'answer_shift_review', { requestId: answered, notes: 'Respuesta' }, other)).toThrow();
  const result = run(s, 'answer_shift_review', { requestId: answered, notes: 'Respuesta' }, cashier);
  expect(adminRequests(result.state).some((e) => e.item.id === answered)).toBe(false);
  expect(() => run(s, 'resolve_request', { requestId: damage, approve: false }, cashier)).toThrow();
  const rejected = run(s, 'resolve_request', { requestId: damage, approve: false }, admin);
  expect(employeeView(rejected.state, cashier).ownRequests?.some((i) => i.id === damage)).toBe(false);
});
it('V64-01 recupera apertura pendiente y mantiene el archivo definitivo del cierre y su explicación', () => {
  const s = fixture(),
    shift = s.shifts[0];
  s.settings[0].rehearsalBaseline = { at: cutoff, countId: 'ref', by: admin.id };
  shift.status = 'requested';
  expect(adminRequests(s)).toContainEqual(expect.objectContaining({ source: 'shift', pending: true }));
  expect(employeeView(s, cashier).shifts.map((x) => x.id)).toContain(shift.id);
  shift.status = 'closed';
  shift.closingReview = { status: 'pending' };
  shift.closingArchive = { at: before, by: admin.id, notes: 'Definitivo', replacementCountId: 'sustituto' };
  s.requests.push({
    id: 'pregunta',
    type: 'shift_explanation',
    at: before,
    by: admin.id,
    referenceId: shift.id,
    status: 'pending',
    notes: 'Histórica',
  });
  expect(adminRequests(s)).toHaveLength(0);
  expect(employeeView(s, cashier).shiftReviewPrompt).toEqual([]);
  expect(() =>
    run(s, 'answer_shift_review', { requestId: 'pregunta', notes: 'Respuesta' }, cashier),
  ).toThrow();
});

it('V64-01 permite cerrar la diferencia de una apertura anterior sin ajustar dinero o inventario', () => {
  const s = fixture(),
    shift = s.shifts[0];
  shift.status = 'closed';
  shift.openingCountId = 'apertura';
  s.counts.push({
    id: 'apertura',
    shiftId: shift.id,
    by: cashier.id,
    kind: 'opening',
    at: before,
    items: {},
    cash: 1010,
    expectedCash: 1000,
    difference: 10,
    notes: 'Prueba',
  });
  s.settings[0].rehearsalBaseline = { at: cutoff, countId: 'ref', by: admin.id };
  expect(adminRequests(s).find((e) => e.item.id === shift.id)?.pending).toBe(true);
  const payload = { shiftId: shift.id, action: 'resolve_opening', notes: 'Verificado' };
  expect(() => run(s, 'review_shift', payload, cashier)).toThrow();
  const result = run(s, 'review_shift', payload, admin);
  expect(adminRequests(result.state).find((e) => e.item.id === shift.id)).toBeUndefined();
  expect(result.state.shifts[0].operationsReview?.openingResolution?.by).toBe(admin.id);
  expect(result.state.stock).toEqual(s.stock);
  expect(result.state.counts).toEqual(s.counts);
});
