import { cashExpected, locationBalance, openingExpectedCash } from './engine.ts';
import { expenseUnpaid } from './expense-payment.ts';
import {
  cutoffMinutes,
  cutoffTime,
  operatingDay,
  recordBusinessDate,
  shiftBusinessDate,
} from './operating-day.ts';
import type { Expense, State, Transfer } from './types.ts';
import { payrollAccruals } from './payroll.ts';

export function financialMonth(state: State, at: string | Date = new Date()) {
  return operatingDay(state.settings[0], at).slice(0, 7);
}

export function paymentOrigin(state: State, expense: Expense) {
  if (expenseUnpaid(expense)) return { id: 'unpaid', label: 'Por pagar' };
  if (expense.source === 'cash') return { id: 'cash', label: 'Caja del turno' };
  if (expense.source === 'personal') return { id: 'personal', label: 'Bolsillo personal' };
  return {
    id: expense.locationId ?? 'treasury',
    label: state.locations.find(({ id }) => id === expense.locationId)?.name ?? 'Caja principal',
  };
}

export function transferInMonth(state: State, transfer: Transfer, month: string) {
  return recordBusinessDate(state, {
    shiftId:
      transfer.shiftId ??
      transfer.executionShiftId ??
      (transfer.from.startsWith('cash:') ? transfer.from.slice(5) : undefined),
    at:
      transfer.type === 'profit'
        ? (transfer.confirmedAt ?? transfer.executedAt ?? transfer.at)
        : (transfer.executedAt ?? transfer.cancellation?.originalExecutedAt ?? transfer.at),
  }).startsWith(month);
}

export function pendingRemittances(state: State, transfers: Transfer[]) {
  const closingTransfers = new Set(
    state.shifts.flatMap(
      (shift) =>
        shift.closingFlow?.versions.flatMap(({ transferId }) => (transferId ? [transferId] : [])) ?? [],
    ),
  );
  return transfers.filter(
    (transfer) =>
      transfer.type === 'transfer' &&
      ['requested', 'in_transit', 'disputed'].includes(transfer.status) &&
      (closingTransfers.has(transfer.id) || transfer.notes === 'Remanente de cierre'),
  );
}

export function outlaysByOrigin(state: State, month: string) {
  const purchaseExpenseIds = new Set(
    state.shipments.filter((row) => row.status !== 'voided').map((row) => row.expenseId),
  );
  const groups = new Map<string, { id: string; label: string; expenses: number; purchases: number }>();
  for (const expense of state.expenses) {
    if (expense.status !== 'approved') continue;
    const entries = payrollAccruals(expense, recordBusinessDate(state, expense)).filter(({ date }) =>
      date.startsWith(month),
    );
    if (!entries.length) continue;
    const amount = entries.reduce((total, entry) => total + entry.expense.amount, 0);
    const origin = paymentOrigin(state, expense);
    const row = groups.get(origin.id) ?? { ...origin, expenses: 0, purchases: 0 };
    if (
      expense.shipmentId ||
      purchaseExpenseIds.has(expense.id) ||
      expense.classification?.group === 'Mercancía e insumos'
    )
      row.purchases += amount;
    else row.expenses += amount;
    groups.set(row.id, row);
  }
  return [...groups.values()];
}

export function moneyBalances(state: State, month: string, now: Date = new Date()) {
  const current = financialMonth(state, now);
  if (month === current) {
    const active = state.shifts.find((shift) => shift.status === 'open');
    return {
      active,
      drawer: active ? cashExpected(state, active.id) : openingExpectedCash(state),
      accounts: state.locations.map((location) => ({
        location,
        amount: locationBalance(state, location.id),
      })),
    };
  }
  if (month > current) return { active: undefined, drawer: null, accounts: [] };
  const next = new Date(month + '-01T12:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  const day = next.toISOString().slice(0, 10);
  const minutes = cutoffMinutes(state.settings[0], day + 'T12:00:00-05:00');
  const before = new Date(day + 'T' + cutoffTime(minutes) + ':00-05:00').toISOString();
  const shifts = state.shifts.filter(
    (shift) => shift.openedAt && shiftBusinessDate(state, shift) <= month + '-31',
  );
  const shift = shifts.toSorted((a, b) => b.openedAt!.localeCompare(a.openedAt!))[0];
  const until = new Date(Date.parse(before) - 1).toISOString();
  const accountRows = state.locations.map((location) => ({
    location,
    amount: locationBalance(state, location.id, { before, month }),
  }));
  if (shift && (!shift.closedAt || shift.closedAt >= before))
    return { active: undefined, drawer: cashExpected(state, shift.id, until), accounts: accountRows };
  const lastCount = state.counts
    .filter(
      ({ at, kind, cash, global, approvedAt }) =>
        cash !== undefined &&
        at < before &&
        (kind === 'closing' || (global && approvedAt && approvedAt < before)),
    )
    .toSorted((a, b) => b.at.localeCompare(a.at))[0];
  const archived = {
    ...state,
    shifts: shifts.filter((item) => item.closedAt && item.closedAt < before),
    settings: [{ ...state.settings[0], lastCountId: lastCount?.id }],
    transfers: state.transfers.flatMap((transfer) => {
      if (transfer.at >= before) return [];
      const cancellation = transfer.cancellation;
      if (cancellation && cancellation.at >= before)
        return [
          {
            ...transfer,
            status: 'in_transit' as const,
            executedAt: cancellation.originalExecutedAt,
            cancellation: undefined,
          },
        ];
      if (
        transfer.status === 'cancelled' &&
        cancellation?.appliedToShiftId &&
        !shifts.some((item) => item.id === cancellation.appliedToShiftId)
      )
        return [{ ...transfer, cancellation: { ...cancellation, appliedToShiftId: undefined } }];
      return [
        transfer.executedAt && transfer.executedAt >= before
          ? { ...transfer, executedAt: undefined }
          : transfer,
      ];
    }),
  };
  return { active: undefined, drawer: openingExpectedCash(archived), accounts: accountRows };
}
