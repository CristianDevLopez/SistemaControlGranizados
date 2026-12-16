import { addDays, businessDay } from './business-date.ts';
import { inRehearsalPeriod, archivedRequest, rehearsalShift, shiftReviewPending } from './closing-archive.ts';
import { countHasDifferences } from './engine.ts';
import { payrollData, type PayrollLiquidation } from './payroll.ts';
import { isPendingProfitAttempt, isProfitLine } from './profit-distributions.ts';
import {
  legacyOpeningNeedsReview,
  pendingInventoryAudit,
  reviewCounts,
  shiftTransfers,
} from './turn-review.ts';
import type { Count, Expense, Payment, Receipt, Request, Shift, Shipment, State, Transfer } from './types.ts';
import { pendingReceiptReviews } from './receipt-review.ts';
import { expensePaymentAssignee } from './expense-payment.ts';

export const requestCategories = {
  shifts: 'Caja',
  profits: 'Utilidades',
  payroll: 'Nómina',
  payments: 'Medios de pago',
  operations: 'Inventario',
  expenses: 'Gastos',
  promotions: 'Promociones',
  sync: 'Sincronización',
  changes: 'Otros admins',
};
export const requestLabels: Record<Request['type'], string> = {
  opening_void: 'Anular apertura',
  payment_change: 'Cambio de medio de pago',
  shift_explanation: 'Solicitud de explicación del turno',
  difference: 'Explicación de diferencia',
  change: 'Propuesta de cambio',
  void: 'Anulación',
  damage: 'Daño o desperdicio',
  unpaid: 'Pedido sin pagar',
  courtesy_excess: 'Cortesía adicional',
  sync: 'Conflicto de sincronización',
};

const categories: Partial<Record<Request['type'], keyof typeof requestCategories>> = {
  payment_change: 'payments',
  change: 'changes',
  shift_explanation: 'shifts',
  difference: 'shifts',
  void: 'shifts',
  unpaid: 'shifts',
  sync: 'sync',
};

export type InboxEntry = {
  at: string;
  pending: boolean;
  category: keyof typeof requestCategories;
} & (
  | { source: 'request'; item: Request }
  | { source: 'shift'; item: Shift }
  | { source: 'transfer'; item: Transfer }
  | { source: 'expense'; item: Expense }
  | { source: 'shipment'; item: Shipment }
  | { source: 'receipt'; item: Receipt }
  | { source: 'payroll'; item: PayrollLiquidation }
  | { source: 'sale_transfer'; item: Payment; shift: Shift }
  | { source: 'inventory_count'; item: Count; shift: Shift }
);

export function shiftRequestLabel(shift: Shift) {
  if (shift.cancellation) return 'Turno anulado';
  if (shift.status === 'requested') return 'Solicitud de apertura de turno';
  if (shift.closingReview?.status === 'returned') return 'Cuadre devuelto a caja';
  if (shift.closingReview?.status === 'approved') return 'Cuadre aprobado';
  if (shift.closingCountId || shift.closingReview?.status === 'pending') return 'Revisión de cuadre';
  if (shift.blindOpening?.status === 'audit') return 'Arqueo de apertura solicitado';
  return 'Revisión de apertura o arqueo';
}

export function pendingSince(at: string, today = businessDay()) {
  const day = businessDay(at);
  return day < addDays(today, -3) ? `Pendiente desde ${day}` : undefined;
}

export function transferPending(status: Transfer['status']) {
  return status === 'requested' || status === 'in_transit' || status === 'disputed';
}

export function adminRequests(state: State) {
  const queue: InboxEntry[] = [];
  for (const item of state.requests) {
    if (item.merma) continue;
    if (!archivedRequest(state, item))
      queue.push({
        source: 'request',
        item,
        at: item.at,
        pending: item.status === 'pending',
        category:
          item.type === 'courtesy_excess' || item.change?.kind === 'save_promotion'
            ? 'promotions'
            : item.supplySurplus ||
                (item.type === 'difference' &&
                  state.counts.some((c) => c.id === item.referenceId && (c.global || c.auditScope))) ||
                item.change?.kind === 'correct_inventory' ||
                item.change?.kind === 'open_package' ||
                item.change?.kind === 'open_bag'
              ? 'operations'
              : (categories[item.type] ?? 'operations'),
      });
  }
  for (const item of state.shifts) {
    if (item.closingArchive) continue;
    const historical = rehearsalShift(state, item);
    for (const payment of shiftTransfers(state, item)) {
      const pending = !item.operationsReview?.verifiedTransfers?.[payment.id];
      if (inRehearsalPeriod(state, payment.at)) continue;
      queue.push({
        source: 'sale_transfer',
        item: payment,
        shift: item,
        at: payment.at,
        category: 'payments',
        pending,
      });
    }
    for (const count of reviewCounts(state, item)) {
      if (
        count.global ||
        count.kind !== 'audit' ||
        item.blindOpening?.auditCountIds?.includes(count.id) ||
        !Object.keys(count.items).length ||
        !countHasDifferences(count)
      )
        continue;
      const pending = pendingInventoryAudit(state, item, count);
      if (!pending && inRehearsalPeriod(state, count.at)) continue;
      queue.push({
        source: 'inventory_count',
        item: count,
        shift: item,
        at: count.at,
        category: 'operations',
        pending,
      });
    }
    const pending =
      shiftReviewPending(item) || (item.status !== 'rejected' && legacyOpeningNeedsReview(state, item));
    if (
      pending ||
      (!historical &&
        (item.cancellation ||
          item.closingReview?.status === 'approved' ||
          item.authorizedBy ||
          item.openingAuthorization))
    )
      queue.push({
        source: 'shift',
        item,
        at: item.closedAt ?? item.openedAt ?? item.requestedAt,
        pending,
        category: 'shifts',
      });
  }
  for (const item of state.transfers) {
    const pending = isProfitLine(item)
      ? item.status === 'disputed' || isPendingProfitAttempt(state, item)
      : transferPending(item.status);
    if (pending || !inRehearsalPeriod(state, item.at))
      queue.push({
        source: 'transfer',
        item,
        at: item.at,
        pending,
        category: item.type === 'profit' ? 'profits' : item.type === 'reimbursement' ? 'expenses' : 'shifts',
      });
  }
  for (const item of state.expenses) {
    const pending = item.status === 'pending' || !!expensePaymentAssignee(item);
    if (pending || !inRehearsalPeriod(state, item.at))
      queue.push({
        source: 'expense',
        item,
        at: item.at,
        pending,
        category: 'expenses',
      });
  }
  for (const item of state.shipments) {
    if (item.status === 'in_transit' || item.status === 'partial')
      queue.push({ source: 'shipment', item, at: item.at, pending: true, category: 'expenses' });
  }
  for (const item of pendingReceiptReviews(state))
    queue.push({
      source: 'receipt',
      item,
      at: item.recordedAt ?? item.at,
      pending: true,
      category: 'expenses',
    });
  for (const item of payrollData(state).liquidations) {
    if (item.status === 'draft') continue;
    queue.push({
      source: 'payroll',
      item,
      at: item.submittedAt ?? item.at,
      pending: item.status === 'pending',
      category: 'payroll',
    });
  }
  return queue.sort((a, b) => b.at.localeCompare(a.at));
}
