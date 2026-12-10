import { assert } from './engine.ts';
import type { Actor, Expense, State } from './types.ts';

export function expensePaid(expense: Expense) {
  if (!['pending', 'approved'].includes(expense.status)) return false;
  return expense.payment ? expense.payment.status === 'paid' : expense.status === 'approved';
}

export function expensePaymentAssignee(expense: Expense) {
  if (!['pending', 'approved'].includes(expense.status)) return;
  if (expense.payment?.status === 'pending_confirmation') return expense.payment.custodianId;
  if (expense.payment?.status === 'unpaid') return expense.by;
}

export function expenseUnpaid(expense: Expense) {
  return ['pending', 'approved'].includes(expense.status) && expense.payment?.status === 'unpaid';
}

export function expenseMatchesStatus(expense: Expense, status: string) {
  return !status || (status === 'unpaid' ? expenseUnpaid(expense) : expense.status === status);
}

export function expensePaymentPlan(state: State, actor: Actor, payload: Record<string, unknown>, at: string) {
  if (payload.paymentMode === undefined) return;
  assert(actor.role === 'admin' && actor.online, 'El pago requiere un administrador conectado.', 'FORBIDDEN');
  const mode = payload.paymentMode;
  assert(mode === 'own' || mode === 'other' || mode === 'unpaid', 'Selecciona quién pagó.');
  const source = payload.paidWith ?? payload.source;
  if (mode === 'unpaid') {
    assert(
      !payload.locationId && (!source || source === 'treasury'),
      'Un pago pendiente no tiene cuenta de origen.',
    );
    return { source: 'treasury' as const, payment: { status: 'unpaid' as const } };
  }
  if (source === 'cash' && mode === 'own') {
    assert(!payload.locationId, 'La caja del turno no usa una cuenta administrativa.');
    return { source, payment: { status: 'paid' as const, confirmedAt: at, by: actor.id } };
  }
  assert(source === 'treasury', 'Selecciona la cuenta administrativa que pagó.');
  const account = state.locations.find((item) => item.id === payload.locationId && item.active);
  assert(account, 'Selecciona una cuenta activa.');
  assert(
    mode === 'own' ? account.custodianId === actor.id : account.custodianId !== actor.id,
    'La cuenta debe corresponder a quien pagó.',
    'FORBIDDEN',
  );
  return {
    source,
    payment:
      mode === 'own'
        ? { status: 'paid' as const, by: actor.id, confirmedAt: at, custodianId: actor.id }
        : { status: 'pending_confirmation' as const, custodianId: account.custodianId },
  };
}
