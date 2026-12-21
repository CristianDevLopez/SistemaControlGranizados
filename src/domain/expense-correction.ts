import { expenseCustodianId, expenseCustodianMessage } from './access.ts';
import { expensePaid } from './expense-payment.ts';
import {
  articles,
  assert,
  cashExpected,
  eventId,
  locationBalance,
  money,
  pendingCashExpenses,
  quantity,
  recordCashExpenseCorrection,
  stockBalances,
} from './engine.ts';
import { operatingDay, recordBusinessDate } from './operating-day.ts';
import type { Count, Expense, Request, Shipment, ShipmentLine, State, StockMovement } from './types.ts';
import { candies, expenseCategories } from './v4-catalog.ts';
import { assertNotDuplicateSupply, duplicateSupplyIds } from './article-names.ts';
import { canLinkLogistics, expenseParts } from './expense-parts.ts';
import { correctPayrollDays, isPayrollCategory, payrollLineTotal } from './payroll.ts';
import { remainingShipmentQuantity, v4Move, v4Note, type V4Context } from './v4-runtime.ts';
import { receiptLineReview } from './receipt-review.ts';

export const expenseCorrectionLabels = {
  edit: 'Editar',
  split: 'Repartir en categorías',
  undo_split: 'Revertir desglose',
  link_shipments: 'Vincular envíos',
  void: 'Anular',
  to_purchase: 'Convertir en compra',
  to_expense: 'Convertir en gasto',
};
export type ExpenseCorrectionAction = keyof typeof expenseCorrectionLabels;
export type ExpenseInventoryTiming = 'original' | 'approval';

type PurchaseStock = Pick<StockMovement, 'article' | 'at' | 'quantity'>;

export function purchaseLineAmount(line: ShipmentLine) {
  return line.lineAmount ?? line.quantity * line.unitCost;
}

export function distributePurchaseAmount(lines: (ShipmentLine & { fixedAmount?: number })[], total: number) {
  const fixed = lines.reduce((sum, line) => sum + (line.fixedAmount ?? 0), 0);
  const available = total - fixed;
  const adjustable = lines.flatMap((line, index) => {
    if (line.fixedAmount !== undefined) return [];
    return [
      {
        index,
        weight: BigInt(Math.round(purchaseLineAmount(line) * 1_000_000)),
      },
    ];
  });
  assert(
    available >= 0 && (adjustable.length || !available),
    'Las líneas fijadas deben permitir repartir el monto.',
  );
  const weight = adjustable.reduce((sum, entry) => sum + entry.weight, 0n);
  const allocations = new Map(
    adjustable.map((entry) => [
      entry.index,
      Number(
        weight ? (BigInt(available) * entry.weight) / weight : BigInt(available) / BigInt(adjustable.length),
      ),
    ]),
  );
  const largest = adjustable.reduce<(typeof adjustable)[number] | undefined>(
    (best, entry) => (!best || entry.weight > best.weight ? entry : best),
    undefined,
  );
  if (largest) {
    const remainder = available - [...allocations.values()].reduce((sum, amount) => sum + amount, 0);
    allocations.set(largest.index, allocations.get(largest.index)! + remainder);
  }
  return lines.map(({ fixedAmount, article, quantity, unitCost }, index) => {
    const amount = fixedAmount ?? allocations.get(index)!;
    return amount === quantity * unitCost
      ? { article, quantity, unitCost }
      : { article, quantity, unitCost: amount / quantity, lineAmount: amount };
  });
}

export function purchaseAdjustmentCount(state: State, adjustment: StockMovement) {
  const proposal = state.shifts
    .flatMap((shift) => shift.v4Reviews ?? [])
    .find((row) => row.id === adjustment.referenceId);
  return state.counts.find((row) => row.id === (proposal?.employeeCountId ?? adjustment.referenceId));
}

export function purchaseAdjustmentCompensations(state: State, movements: PurchaseStock[]) {
  const reasons = new Set([
    'closing_adjustment',
    'approved_employee_count',
    'admin_count',
    'audit_adjustment',
    'global_adjustment',
  ]);
  const compensated = new Map<string, number>();
  for (const row of state.stock)
    if (row.adjustmentId)
      compensated.set(row.adjustmentId, (compensated.get(row.adjustmentId) ?? 0) + Math.abs(row.quantity));
  const result: { adjustment: StockMovement; quantity: number; at: string }[] = [];
  const outstanding = new Map<string, number>();
  const effective = movements.toSorted((a, b) => a.at.localeCompare(b.at));
  for (const adjustment of state.stock
    .filter((row) => reasons.has(row.reason))
    .map((row) => {
      const count = purchaseAdjustmentCount(state, row);
      return { adjustment: row, cutoff: count?.cutoffAt ?? count?.at ?? row.at };
    })
    .sort((a, b) => a.cutoff.localeCompare(b.cutoff))) {
    const { adjustment: row, cutoff } = adjustment;
    // The movement can be recorded long after the count it adjusted.
    const amount = effective
      .filter((move) => move.article === row.article && move.at <= cutoff)
      .reduce((sum, row) => sum + row.quantity, 0);
    const wanted = amount - (outstanding.get(row.article) ?? 0);
    if (!wanted || Math.sign(wanted) !== Math.sign(row.quantity)) continue;
    const magnitude = Math.min(
      Math.abs(wanted),
      Math.max(0, Math.abs(row.quantity) - (compensated.get(row.id) ?? 0)),
    );
    if (!magnitude) continue;
    const applied = Math.sign(wanted) * magnitude;
    outstanding.set(row.article, (outstanding.get(row.article) ?? 0) + applied);
    result.push({ adjustment: row, quantity: -applied, at: cutoff });
  }
  return result;
}

export function compensatePurchaseStock(
  ctx: V4Context,
  movements: PurchaseStock[],
  referenceId: string,
  earliestAt?: string,
) {
  for (const { adjustment, quantity, at } of purchaseAdjustmentCompensations(ctx.state, movements)) {
    const effectiveAt = earliestAt && earliestAt > at ? earliestAt : at;
    v4Move(
      { ...ctx, at: effectiveAt },
      adjustment.article,
      quantity,
      'purchase_count_compensation',
      referenceId,
      adjustment.id,
    );
    Object.assign(ctx.state.stock.at(-1)!, { adjustmentId: adjustment.id, recordedAt: ctx.at });
  }
}

export function isPurchaseStock(reason: string) {
  return reason === 'expense_purchase' || reason === 'purchase_reversal';
}

export function purchaseReceiptPreview(
  state: State,
  movements: PurchaseStock[],
  options: { undoAdjustment: boolean; recordedAt: string; retroactive?: boolean },
) {
  const { undoAdjustment, recordedAt, retroactive } = options;
  const adjustments = undoAdjustment ? purchaseAdjustmentCompensations(state, movements) : [];
  const preview = [
    ...movements.map((row) => ({ ...row, at: retroactive ? row.at : recordedAt, reason: 'receipt' })),
    ...adjustments.map(({ adjustment, quantity, at }) => ({
      article: adjustment.article,
      adjustmentId: adjustment.id,
      quantity,
      at: !retroactive && recordedAt > at ? recordedAt : at,
      reason: 'purchase_count_compensation',
    })),
  ];
  return previewPurchaseStock(state, preview, recordedAt);
}

function previewPurchaseStock(
  state: State,
  movements: (PurchaseStock & Pick<StockMovement, 'reason' | 'adjustmentId'>)[],
  recordedAt: string,
) {
  const preview = movements.map((row, index) => ({
    ...row,
    id: 'preview-purchase-' + index,
    eventId: 'preview-purchase',
    referenceId: 'preview-purchase',
    by: '',
    recordedAt,
  }));
  return { ...state, stock: [...state.stock, ...preview] };
}

export function isHistoricalPurchaseMovement(row: StockMovement) {
  return (
    isPurchaseStock(row.reason) ||
    row.reason === 'purchase_count_compensation' ||
    (['receipt', 'receipt_correction'].includes(row.reason) && !!row.recordedAt && row.recordedAt > row.at)
  );
}

export function purchaseContributions(state: State, purchase: Shipment) {
  const receipts = new Set(
    state.receipts.filter((receipt) => receipt.shipmentId === purchase.id).map((receipt) => receipt.id),
  );
  return sumPurchaseStock(
    state.stock.filter(
      (row) =>
        (isPurchaseStock(row.reason) && row.referenceId === purchase.id) ||
        (['receipt', 'receipt_correction'].includes(row.reason) && receipts.has(row.referenceId)),
    ),
  );
}

export function purchaseReversalMovements(state: State, purchase: Shipment) {
  return purchaseContributions(state, purchase).map((row) => ({ ...row, quantity: -row.quantity }));
}

export function purchaseReversalPreview(state: State, purchase: Shipment, recordedAt: string) {
  const movements = purchaseReversalMovements(state, purchase);
  const adjustments = purchaseAdjustmentCompensations(state, movements);
  const before = stockBalances(state);
  const after = stockBalances(
    previewPurchaseStock(
      state,
      [
        ...adjustments.map(({ adjustment, quantity, at }) => ({
          article: adjustment.article,
          adjustmentId: adjustment.id,
          quantity,
          at,
          reason: 'purchase_count_compensation',
        })),
        ...movements.map((row) => ({ ...row, reason: 'purchase_reversal' })),
      ],
      recordedAt,
    ),
  );
  return {
    impacts: [...new Set(movements.map(({ article }) => article))].map((article) => ({
      article,
      before: before[article] ?? 0,
      after: after[article] ?? 0,
    })),
    compensated: adjustments.length > 0,
  };
}

function sumPurchaseStock(movements: PurchaseStock[]) {
  const byDate = new Map<string, PurchaseStock>();
  for (const row of movements) {
    const at = new Date(row.at).toISOString();
    const key = row.article + ':' + at;
    const entry = byDate.get(key);
    if (entry) entry.quantity += row.quantity;
    else byDate.set(key, { article: row.article, at, quantity: row.quantity });
  }
  return [...byDate.values()]
    .filter((row) => Math.abs(row.quantity) >= 1e-7)
    .sort((a, b) => a.at.localeCompare(b.at) || a.article.localeCompare(b.article));
}

function purchaseStockDates(movements: PurchaseStock[]) {
  const totals = new Map<string, number>();
  for (const { at, quantity } of movements) totals.set(at, (totals.get(at) ?? 0) + quantity);
  return [...totals].map(([at, quantity]) => ({ at, quantity }));
}

function receivedPurchaseChanges(
  state: State,
  purchase: Shipment,
  items: ShipmentLine[],
  receipts: State['receipts'],
  posted: PurchaseStock[],
) {
  const receiptDates = new Map(receipts.map((receipt) => [receipt.id, receipt.at]));
  // The receipt ledger includes damage cleared by review and excludes subsequent edits to the purchase.
  const received = sumPurchaseStock([
    ...state.stock.flatMap((row) => {
      const at = receiptDates.get(row.referenceId);
      return at && ['receipt', 'receipt_correction'].includes(row.reason) ? [{ ...row, at }] : [];
    }),
    ...(purchase.confirmedReceiptAdditions ?? []),
  ]);
  const originalArticles = new Set(received.map((row) => row.article));
  const byArticle = Map.groupBy(received, (row) => row.article);
  const availableByDate = new Map(purchaseStockDates(received).map(({ at, quantity }) => [at, quantity]));
  const existing = new Map(purchase.items.map((line) => [line.article, line.quantity]));
  const unchanged = (line: ShipmentLine) => existing.get(line.article) === line.quantity;
  const expected: PurchaseStock[] = [];
  const retained = new Map<string, number>();
  const reserve = (row: PurchaseStock) => {
    expected.push(row);
    retained.set(row.article, (retained.get(row.article) ?? 0) + row.quantity);
    availableByDate.set(row.at, (availableByDate.get(row.at) ?? 0) - row.quantity);
  };
  const increases = (line: ShipmentLine) => line.quantity > (existing.get(line.article) ?? 0);
  const reclassifiesPackages = items.some((line) => line.article.startsWith('package:') && increases(line));
  // Keep approved allocations for unchanged order lines, including reclassified stock.
  // A changed or newly added line must not take units already assigned to those lines.
  const fixedArticles = new Set(items.filter(unchanged).map((line) => line.article));
  const datedRecoveries = new Map<string, { at: string; quantity: number }[]>();
  for (const row of state.stock) {
    const physicalAt = receiptDates.get(row.referenceId);
    if (!physicalAt || row.reason !== 'receipt_correction' || row.quantity <= 1e-7) continue;
    const accountingAt = new Date(row.at).toISOString();
    const at = new Date(physicalAt).toISOString();
    if (at === accountingAt) continue;
    const key = row.article + ':' + accountingAt;
    const matches = datedRecoveries.get(key) ?? [];
    matches.push({ at, quantity: row.quantity });
    datedRecoveries.set(key, matches);
  }
  const unusedByArticle = new Map(
    [...byArticle].map(([article, rows]) => [
      article,
      new Map(rows.map(({ at, quantity }) => [at, quantity])),
    ]),
  );
  const consume = (article: string, at: string, amount: number) => {
    const quantity = Math.min(amount, receivedCapacity(article, availableByDate.get(at) ?? 0));
    if (quantity > 1e-7) {
      availableByDate.set(at, availableByDate.get(at)! - quantity);
      const own = unusedByArticle.get(article);
      if (own?.has(at)) own.set(at, Math.max(0, own.get(at)! - quantity));
    }
    return quantity;
  };
  const fixed = posted
    .filter((row) => fixedArticles.has(row.article) && row.quantity > 1e-7)
    .map((row) => ({ row, remaining: row.quantity }));
  // Net posted amounts retain their accounting dates even when stock was received earlier.
  // Attribute dated recoveries before using spare capacity so later reviews cannot reserve twice.
  for (const entry of fixed) {
    const { row } = entry;
    expected.push(row);
    retained.set(row.article, (retained.get(row.article) ?? 0) + row.quantity);
    for (const recovery of datedRecoveries.get(row.article + ':' + row.at) ?? []) {
      if (entry.remaining <= 1e-7) break;
      entry.remaining -= consume(row.article, recovery.at, Math.min(entry.remaining, recovery.quantity));
    }
  }
  const consumeOwn = (article: string, at: string, amount: number) =>
    consume(article, at, Math.min(amount, unusedByArticle.get(article)?.get(at) ?? 0));
  for (const entry of fixed) entry.remaining -= consumeOwn(entry.row.article, entry.row.at, entry.remaining);
  // Older shipment corrections lack a receipt reference. Reserve each article's own
  // physical units across all receipts before any row can borrow another article's units.
  for (const entry of fixed) {
    for (const at of unusedByArticle.get(entry.row.article)?.keys() ?? []) {
      if (entry.remaining <= 1e-7) break;
      entry.remaining -= consumeOwn(entry.row.article, at, entry.remaining);
    }
  }
  for (const entry of fixed) entry.remaining -= consume(entry.row.article, entry.row.at, entry.remaining);
  for (const { row, remaining } of fixed) {
    let pending = remaining;
    for (const at of availableByDate.keys()) {
      if (pending <= 1e-7) break;
      pending -= consume(row.article, at, pending);
    }
  }
  for (const line of items.filter((item) => originalArticles.has(item.article) && !unchanged(item))) {
    const dates = (byArticle.get(line.article) ?? []).map((row) => ({
      ...row,
      quantity: Math.min(row.quantity, receivedCapacity(line.article, availableByDate.get(row.at) ?? 0)),
    }));
    const receivedQuantity = dates.reduce((sum, row) => sum + row.quantity, 0);
    if (
      reclassifiesPackages &&
      line.article.startsWith('package:') &&
      line.quantity < (existing.get(line.article) ?? 0) &&
      line.quantity < receivedQuantity
    ) {
      // Round the units being reclassified, not those staying in their original size.
      const removedByDate = new Map(
        allocateReceivedStock({ ...line, quantity: receivedQuantity - line.quantity }, dates).map((row) => [
          row.at,
          row.quantity,
        ]),
      );
      for (const row of dates) {
        const quantity = row.quantity - (removedByDate.get(row.at) ?? 0);
        if (quantity > 1e-7) reserve({ ...row, quantity });
      }
      continue;
    }
    for (const row of allocateReceivedStock(line, dates)) reserve(row);
  }
  for (const line of items.filter((item) => !increases(item) && !unchanged(item))) {
    let remaining = line.quantity - (retained.get(line.article) ?? 0);
    if (remaining <= 1e-7) continue;
    const reservedAt = new Map(
      expected.filter((row) => row.article === line.article).map((row) => [row.at, row.quantity]),
    );
    for (const row of posted.filter((move) => move.article === line.article && move.quantity > 0)) {
      const available = availableByDate.get(row.at) ?? 0;
      const reclassified = row.quantity - (reservedAt.get(row.at) ?? 0);
      const quantity = Math.min(reclassified, remaining, receivedCapacity(line.article, available));
      if (quantity <= 1e-7) continue;
      reserve({ ...row, quantity });
      remaining -= quantity;
    }
  }
  // A new or enlarged line may use the spare units. Unchanged shortages stay as recorded.
  for (const line of items.filter(increases)) {
    const dates = [...availableByDate].map(([at, quantity]) => ({ at, quantity }));
    const remaining = line.quantity - (retained.get(line.article) ?? 0);
    if (remaining <= 1e-7) continue;
    for (const row of allocateReceivedStock({ ...line, quantity: remaining }, dates)) reserve(row);
  }
  return {
    changes: sumPurchaseStock([...expected, ...posted.map((row) => ({ ...row, quantity: -row.quantity }))]),
    dates: purchaseStockDates(received),
  };
}

function receivedCapacity(article: string, quantity: number) {
  return Math.max(0, article.startsWith('liquid:') ? quantity : Math.floor(quantity));
}

function correctedReceiptRemainder(
  state: State,
  purchase: Shipment,
  items: ShipmentLine[],
  posted: PurchaseStock[],
) {
  const covered = new Map(
    purchase.items.map(({ article, quantity }) => [
      article,
      purchase.status === 'received'
        ? quantity
        : quantity - remainingShipmentQuantity(state, purchase, article),
    ]),
  );
  const stocked = new Map<string, number>();
  for (const row of posted) stocked.set(row.article, (stocked.get(row.article) ?? 0) + row.quantity);
  const outstanding = items.map(({ article, quantity }) => ({
    article,
    quantity: Math.max(0, quantity - Math.max(covered.get(article) ?? 0, stocked.get(article) ?? 0)),
  }));
  const knownUnits = [...covered.values()].reduce((sum, quantity) => sum + quantity, 0);
  const assigned = items.reduce((sum, line, index) => sum + line.quantity - outstanding[index].quantity, 0);
  let spare = Math.max(0, knownUnits - assigned);
  return outstanding.flatMap(({ article, quantity }) => {
    const reused = Math.min(quantity, receivedCapacity(article, spare));
    spare -= reused;
    return quantity - reused > 1e-7 ? [{ article, quantity: quantity - reused }] : [];
  });
}

function apportionConfirmedArrival(
  article: string,
  quantity: number,
  dates: ReturnType<typeof purchaseStockDates>,
) {
  const weight = dates.reduce((sum, row) => sum + row.quantity, 0);
  let assigned = 0;
  return dates.flatMap((row, index) => {
    const share = (quantity * row.quantity) / weight;
    const allocated = index === dates.length - 1 ? quantity - assigned : receivedCapacity(article, share);
    assigned += allocated;
    return allocated > 1e-7 ? [{ article, at: row.at, quantity: allocated }] : [];
  });
}

function allocateReceivedStock(
  line: ShipmentLine,
  dates: { at: string; quantity: number }[],
): PurchaseStock[] {
  const fractional = line.article.startsWith('liquid:');
  const capacity = dates.map(({ quantity }) => receivedCapacity(line.article, quantity));
  const weight = capacity.reduce((sum, quantity) => sum + quantity, 0);
  if (weight <= 1e-7) return [];
  const total = Math.min(line.quantity, weight);
  const allocations = dates.map(({ at }, index) => {
    const proportion = (total * capacity[index]) / weight;
    return { article: line.article, at, quantity: fractional ? proportion : Math.floor(proportion) };
  });
  let remainder = total - allocations.reduce((sum, row) => sum + row.quantity, 0);
  for (let index = allocations.length - 1; index >= 0 && remainder > 1e-7; index--) {
    const row = allocations[index];
    const addition = Math.min(remainder, capacity[index] - row.quantity);
    row.quantity += addition;
    remainder -= addition;
  }
  return allocations.filter((row) => row.quantity > 1e-7);
}

export function canEditPurchaseItems(state: State, purchase: Shipment) {
  if (purchase.directPurchase) return true;
  const receipts = state.receipts.filter((receipt) => receipt.shipmentId === purchase.id);
  if (purchase.status === 'in_transit') return !receipts.length;
  return (
    (purchase.status === 'received' || !!purchase.pendingAfterCorrection) &&
    receipts.length > 0 &&
    receipts.every((receipt) =>
      Object.keys(receipt.items).every(
        (article) =>
          (!receipt.damaged[article] && receipt.missing?.[article] !== 'lost') ||
          !!receiptLineReview(state, receipt, article),
      ),
    )
  );
}

export function isExpenseCorrection(request: Request) {
  return (
    request.type === 'change' &&
    request.change?.kind === 'v4' &&
    request.change.command.payload.action === 'correct_expense'
  );
}

export function purchaseForExpense(state: State, expense: Expense) {
  return state.shipments.find(
    (shipment) =>
      shipment.status !== 'voided' &&
      (shipment.expenseId === expense.id || shipment.id === expense.shipmentId),
  );
}

function dateAt(value: unknown, fallback: string, now: string) {
  if (value === undefined) return fallback;
  assert(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    'Fecha inválida.',
  );
  const at = new Date(value).toISOString();
  assert(at <= now, 'La fecha de la corrección no puede estar en el futuro.');
  return at;
}

function shortText(value: unknown, label: string, max: number, allowEmpty = false) {
  assert(
    typeof value === 'string' && (allowEmpty || value.trim()) && value.trim().length <= max,
    label + ' inválido.',
  );
  return value.trim();
}

function linesForPurchase(state: State, value: unknown, total: number, previous: ShipmentLine[] = []) {
  assert(Array.isArray(value) && value.length > 0 && value.length <= 100, 'Agrega entre 1 y 100 artículos.');
  const available = new Set(articles(state).map((article) => article.id));
  const looseCandies = new Set(candies(state).map((candy) => candy.id));
  const lines: (ShipmentLine & { fixedAmount?: number })[] = value.map((line) => {
    assert(
      line &&
        typeof line.article === 'string' &&
        ((available.has(line.article) && !looseCandies.has(line.article)) ||
          previous.some(
            (old) =>
              old.article === line.article &&
              old.quantity === line.quantity &&
              old.unitCost === line.unitCost,
          )),
      'Selecciona un artículo disponible para compra.',
    );
    const count = quantity(line.quantity);
    assert(
      Number.isInteger(count) || line.article.startsWith('liquid:'),
      'Usa cantidades enteras para paquetes y unidades.',
    );
    const old = previous.find((entry) => entry.article === line.article && entry.unitCost === line.unitCost);
    return {
      article: line.article,
      quantity: count,
      unitCost: old?.unitCost ?? money(line.unitCost, 'Costo unitario', true),
      ...(old?.quantity === count && old?.lineAmount !== undefined ? { lineAmount: old.lineAmount } : {}),
      ...(line.fixedAmount !== undefined && { fixedAmount: money(line.fixedAmount, 'Importe fijado', true) }),
    };
  });
  assert(new Set(lines.map((line) => line.article)).size === lines.length, 'No repitas artículos.');
  // Un insumo repetido solo se conserva en la compra que ya lo tenía, sin subir su cantidad.
  const duplicates = duplicateSupplyIds(state);
  for (const line of lines.filter((row) => duplicates.has(row.article))) {
    const kept = previous
      .filter((old) => old.article === line.article)
      .reduce((sum, old) => sum + old.quantity, 0);
    if (line.quantity > kept) assertNotDuplicateSupply(state, line.article, duplicates);
  }
  if (
    previous.length &&
    (lines.some((line) => line.fixedAmount !== undefined) ||
      lines.reduce((sum, line) => sum + purchaseLineAmount(line), 0) !== total)
  )
    return distributePurchaseAmount(lines, total);
  assert(
    Math.abs(lines.reduce((sum, line) => sum + purchaseLineAmount(line), 0) - total) < 1e-7,
    'Los artículos deben sumar exactamente el monto del gasto.',
  );
  return lines;
}

function shipmentLinks(state: State, input: unknown): string[] {
  assert(
    Array.isArray(input) &&
      input.length <= 100 &&
      input.every((id) =>
        state.shipments.some((shipment) => shipment.id === id && shipment.status !== 'voided'),
      ),
    'Selecciona envíos disponibles.',
  );
  return [...new Set(input)];
}

export function planExpenseCorrection(state: State, target: Record<string, unknown>, now: string) {
  const action = target.operation as ExpenseCorrectionAction;
  assert(Object.hasOwn(expenseCorrectionLabels, action), 'Selecciona una corrección válida.');
  const shipment =
    target.shipmentId === undefined ? undefined : state.shipments.find((row) => row.id === target.shipmentId);
  const expense = state.expenses.find((row) => row.id === (target.expenseId ?? shipment?.expenseId));
  const purchase = expense ? purchaseForExpense(state, expense) : shipment;
  assert(
    (expense || purchase) &&
      (target.shipmentId === undefined || shipment === purchase) &&
      purchase?.status !== 'voided' &&
      expense?.status !== 'voided' &&
      expense?.status !== 'rejected',
    'El gasto o la compra ya no está disponible.',
  );
  assert(!target.expenseId || expense?.id === target.expenseId, 'Gasto no disponible.');
  const referenceId = expense?.id ?? purchase!.id;
  assert(
    target.version === (expense?.correctionVersion ?? purchase?.correctionVersion ?? 0),
    'El registro cambió. Abre la corrección de nuevo.',
  );
  const reason = v4Note(target.reason);
  assert(action !== 'to_expense' || (purchase && expense), 'Selecciona una compra con pago registrado.');
  assert(action !== 'to_purchase' || (expense && !purchase), 'Selecciona un gasto sin compra asociada.');

  assert(
    !expense?.splits?.length || !['to_expense', 'to_purchase'].includes(action),
    'Revierte primero el desglose del gasto.',
  );

  const originalAt = expense?.at ?? purchase!.at;
  let businessDate = recordBusinessDate(state, expense ?? purchase!);
  const nextExpense = expense ? { ...expense } : undefined;
  if (expense?.payroll && nextExpense) {
    assert(action === 'edit' || action === 'void', 'Corrige los días del pago desde Nómina.');
    if (action === 'edit') {
      const days = correctPayrollDays(state, expense, target.payrollDays);
      nextExpense.payroll = { ...expense.payroll, days };
      nextExpense.amount = payrollLineTotal(days);
    }
  }
  let nextPurchase = purchase ? { ...purchase } : undefined;
  const shouldVoidPurchase = (action === 'void' || action === 'to_expense') && purchase;
  let contributions = shouldVoidPurchase ? purchaseContributions(state, shouldVoidPurchase) : [];
  let incoming: ShipmentLine[] = [];
  let inventoryOriginalAt = contributions[0]?.at ?? originalAt;
  let receptionDates: { at: string; quantity: number }[] = [];
  let preserveReceptionDates = false;
  let receiptAdditions: PurchaseStock[] | undefined;
  let additionalToConfirm: { article: string; quantity: number }[] = [];
  let moveImmediate = false;

  if (shouldVoidPurchase)
    assert(
      state.receipts
        .filter((receipt) => receipt.shipmentId === shouldVoidPurchase.id)
        .every((receipt) =>
          Object.keys(receipt.items).every(
            (article) =>
              (!(receipt.damaged[article] > 0) && receipt.missing?.[article] !== 'lost') ||
              receiptLineReview(state, receipt, article),
          ),
        ),
      'Resuelve las novedades de recepción antes de anular el envío.',
    );

  if (action === 'split') {
    assert(expense && nextExpense && !purchase, 'Selecciona un gasto sin compra asociada.');
    const rows = target.splits;
    assert(Array.isArray(rows) && rows.length >= 2 && rows.length <= 20, 'Agrega entre 2 y 20 categorías.');
    const previous = expenseParts(state, expense);
    const categories = expenseCategories(state);
    const parts = rows.map((row) => {
      assert(row && typeof row === 'object', 'Revisa las categorías del desglose.');
      const classification = categories.find(
        (category) =>
          category.name === row.category &&
          category.active !== false &&
          !isPayrollCategory(category.name) &&
          category.group !== 'Mercancía e insumos',
      );
      assert(classification, 'Selecciona una categoría activa de gasto.');
      const notes =
        row.notes === undefined ? undefined : shortText(row.notes, 'Detalle de la parte', 150, true);
      return {
        classification: structuredClone(classification),
        amount: money(row.amount, 'Importe de la categoría'),
        notes: notes || undefined,
        shipmentIds: previous.find((part) => part.classification.name === classification.name)?.shipmentIds,
      };
    });
    assert(
      new Set(parts.map((part) => part.classification.name)).size === parts.length,
      'Usa categorías diferentes.',
    );
    assert(
      parts.reduce((sum, part) => sum + part.amount, 0) === expense.amount,
      'El desglose debe sumar exactamente el pago original.',
    );
    // A split with a single eligible line can keep the original links if its category changed.
    const eligible = parts.filter(canLinkLogistics);
    const links =
      previous.length === 1 && canLinkLogistics(previous[0]) ? previous[0].shipmentIds : undefined;
    if (eligible.length === 1 && !eligible[0].shipmentIds?.length && links?.length)
      eligible[0].shipmentIds = links;
    nextExpense.splits = parts;
  }
  if (action === 'undo_split') {
    assert(nextExpense?.splits?.length, 'El gasto no tiene un desglose vigente.');
    delete nextExpense.splits;
  }
  if (action === 'link_shipments') {
    assert(expense && nextExpense && !purchase, 'Selecciona un gasto sin compra asociada.');
    const part = expenseParts(state, expense).find((line) => line.classification.name === target.category);
    assert(part && canLinkLogistics(part), 'Solo se vinculan flete, transporte o comisión.');
    const ids = shipmentLinks(state, target.shipmentIds);
    assert(
      ids.length !== (part.shipmentIds?.length ?? 0) || ids.some((id) => !part.shipmentIds?.includes(id)),
      'No hay cambios para guardar.',
    );
    if (expense.splits?.length) {
      nextExpense.splits = expense.splits.map((line) =>
        line.classification.name === target.category ? { ...line, shipmentIds: ids } : line,
      );
    } else {
      nextExpense.shipmentIds = ids;
    }
  }

  if (action === 'void' && nextExpense) nextExpense.status = 'voided';
  if (shouldVoidPurchase) nextPurchase!.status = 'voided';
  if (action === 'to_expense') {
    delete nextExpense!.shipmentId;
    nextExpense!.shipmentIds = nextExpense!.shipmentIds?.filter((id) => id !== purchase!.id);
  }

  if (!expense?.payroll && (action === 'edit' || action === 'to_expense' || action === 'to_purchase')) {
    const isPurchase = action === 'to_purchase' || (action === 'edit' && !!purchase);
    if (nextExpense && (target.category !== undefined || action !== 'edit')) {
      assert(!nextExpense.splits?.length, 'Cambia las categorías desde el desglose.');
      const category = expenseCategories(state).find(
        (item) =>
          item.name === target.category &&
          item.active !== false &&
          (!isPayrollCategory(item.name) || (action === 'edit' && item.name === expense?.category)) &&
          (item.group === 'Mercancía e insumos') === isPurchase,
      );
      assert(category, 'Selecciona una categoría activa del grupo correspondiente.');
      nextExpense.category = category.name;
      nextExpense.classification = structuredClone(category);
      if (action !== 'edit' || !canLinkLogistics({ classification: category }))
        delete nextExpense.shipmentIds;
    }
    if (action === 'edit') {
      const at = dateAt(target.at, originalAt, now);
      if (purchase && at !== originalAt) businessDate = operatingDay(state.settings[0], at);
      const prior = expense ?? purchase!;
      const supplier =
        target.supplier === undefined ? prior.supplier : shortText(target.supplier, 'Proveedor', 100);
      const supplierId = supplier === prior.supplier ? prior.supplierId : undefined;
      const notes = target.notes === undefined ? prior.notes : shortText(target.notes, 'Detalle', 1500, true);
      const evidenceId = target.evidenceId === null ? undefined : (target.evidenceId ?? prior.evidenceId);
      assert(
        evidenceId === undefined ||
          (typeof evidenceId === 'string' &&
            (evidenceId === prior.evidenceId ||
              state.attachments.some((item) => item.id === evidenceId && item.status === 'uploaded'))),
        'Foto no disponible.',
      );
      if (nextPurchase)
        Object.assign(nextPurchase, { at, supplier, supplierId, notes, evidenceId, businessDate });
      if (nextExpense && expense) {
        Object.assign(nextExpense, { at, supplier, supplierId, notes, evidenceId });
        if (target.amount !== undefined) {
          const amount = money(target.amount);
          assert(
            !expense.splits?.length || amount === expense.amount,
            'Revierte el desglose antes de cambiar el pago.',
          );
          nextExpense.amount = amount;
        }
        // Older clients can still submit the shipment field in an edit.
        if (target.shipmentIds !== undefined) {
          const ids = shipmentLinks(state, target.shipmentIds);
          assert(
            !ids.length ||
              (!isPurchase &&
                !expense.splits?.length &&
                canLinkLogistics(expenseParts(state, nextExpense)[0])),
            'Solo se vinculan flete, transporte o comisión.',
          );
          if (!expense.splits?.length) nextExpense.shipmentIds = ids.length ? ids : undefined;
        }
        const source = target.source ?? expense.source;
        assert(
          source === 'cash' || source === 'treasury' || source === 'personal',
          'Origen del pago inválido.',
        );
        const shiftId =
          source === 'cash'
            ? (target.shiftId ?? expense.shiftId)
            : source === 'personal'
              ? expense.shiftId
              : undefined;
        const locationId = source === 'treasury' ? (target.locationId ?? expense.locationId) : undefined;
        if (purchase && expense.source === 'cash' && at !== originalAt) {
          const originalShift = state.shifts.find((row) => row.id === expense.shiftId);
          assert(
            source === 'cash' &&
              shiftId === expense.shiftId &&
              originalShift?.openedAt &&
              at >= originalShift.openedAt &&
              at <= (originalShift.closedAt ?? now),
            'La fecha de la compra debe pertenecer al turno de caja original.',
          );
        }
        if (source === 'cash') {
          const shift = state.shifts.find((row) => row.id === shiftId && row.openedAt);
          assert(shift, 'Selecciona un turno abierto o cerrado.');
          if (source !== expense.source || shift.id !== expense.shiftId) {
            assert(
              at >= shift.openedAt! && at <= (shift.closedAt ?? now),
              'La fecha debe pertenecer al turno de caja seleccionado.',
            );
            nextExpense.cashAt = at;
          } else if (at !== expense.at) {
            nextExpense.cashAt = expense.cashAt ?? expense.at;
          }
        } else {
          delete nextExpense.cashAt;
        }
        if (source === 'treasury' && expense.payment?.status !== 'unpaid')
          assert(
            state.locations.some(
              (row) => row.id === locationId && (row.active || row.id === expense.locationId),
            ),
            'Selecciona la cuenta que pagó.',
          );
        if (
          expense.payment &&
          (source !== expense.source || locationId !== expense.locationId || shiftId !== expense.shiftId)
        )
          assert(false, 'El origen del pago se resuelve desde el registro de pago.');
        Object.assign(nextExpense, { source, shiftId, locationId });
      }
      if (
        purchase &&
        nextPurchase &&
        (target.items !== undefined || nextExpense?.amount !== expense?.amount)
      ) {
        const originalAmount =
          expense?.amount ?? purchase.items.reduce((sum, line) => sum + purchaseLineAmount(line), 0);
        const items = linesForPurchase(
          state,
          target.items ?? purchase.items,
          nextExpense?.amount ?? originalAmount,
          purchase.items,
        );
        const changed =
          items.length !== purchase.items.length ||
          items.some(
            (line) =>
              !purchase.items.some(
                (old) =>
                  line.article === old.article &&
                  line.quantity === old.quantity &&
                  purchaseLineAmount(line) === purchaseLineAmount(old),
              ),
          );
        if (changed) {
          assert(
            canEditPurchaseItems(state, purchase),
            'Termina de conciliar la recepción antes de cambiar sus artículos.',
          );
          nextPurchase.items = items;
          const changesQuantity = (line: ShipmentLine, other: ShipmentLine[]) =>
            !other.some((entry) => entry.article === line.article && entry.quantity === line.quantity);
          const removed = new Set(
            purchase.items.filter((line) => changesQuantity(line, items)).map((line) => line.article),
          );
          const added = items.filter((line) => changesQuantity(line, purchase.items));
          if (
            (purchase.status === 'received' || purchase.pendingAfterCorrection) &&
            (removed.size || added.length)
          ) {
            const entryStock = purchaseContributions(state, purchase);
            contributions = entryStock.filter((row) => removed.has(row.article));
            const receipts = state.receipts.filter((row) => row.shipmentId === purchase.id);
            preserveReceptionDates = receipts.length > 0;
            inventoryOriginalAt = contributions[0]?.at ?? entryStock[0]?.at ?? purchase.at;
            receptionDates = purchaseStockDates(contributions.length ? contributions : entryStock);
            incoming = added;
            if (receipts.some((row) => !row.immediate) || purchase.pendingAfterCorrection) {
              const { changes, dates } = receivedPurchaseChanges(
                state,
                purchase,
                items,
                receipts,
                entryStock,
              );
              contributions = changes
                .filter((row) => row.quantity < 0)
                .map((row) => ({ ...row, quantity: -row.quantity }));
              receiptAdditions = changes.filter((row) => row.quantity > 0);
              const finalStock = sumPurchaseStock([...entryStock, ...changes]);
              additionalToConfirm = correctedReceiptRemainder(state, purchase, items, finalStock);
              if (target.additionalItemsReceived === true && additionalToConfirm.length) {
                const confirmed = additionalToConfirm.flatMap(({ article, quantity }) => {
                  const matchingDates = purchaseStockDates(
                    finalStock.filter((row) => row.article === article),
                  );
                  const arrivalDates = matchingDates.length ? matchingDates : dates;
                  return apportionConfirmedArrival(
                    article,
                    quantity,
                    arrivalDates.length ? arrivalDates : [{ at: inventoryOriginalAt, quantity: 1 }],
                  );
                });
                receiptAdditions = sumPurchaseStock([...receiptAdditions, ...confirmed]);
                nextPurchase.confirmedReceiptAdditions = [
                  ...(purchase.confirmedReceiptAdditions ?? []),
                  ...confirmed,
                ];
              }
              const waiting = target.additionalItemsReceived === true ? [] : additionalToConfirm;
              nextPurchase.pendingAfterCorrection = Object.fromEntries(
                waiting.map(({ article, quantity }) => [article, quantity]),
              );
              nextPurchase.status = waiting.length ? 'partial' : 'received';
              const increases = Map.groupBy(receiptAdditions, (row) => row.article);
              incoming = items.flatMap((line) => {
                const additions = increases.get(line.article);
                return additions
                  ? [{ ...line, quantity: additions.reduce((sum, row) => sum + row.quantity, 0) }]
                  : [];
              });
              receptionDates = dates;
            }
            if (!purchase.directPurchase) nextPurchase.inventoryReplaced = true;
          }
        }
      }
      if (
        purchase &&
        nextPurchase &&
        at !== originalAt &&
        (purchase.directPurchase ||
          state.receipts.some((receipt) => receipt.shipmentId === purchase.id && receipt.immediate))
      ) {
        const otherStock = purchaseContributions(state, purchase).filter(
          (line) =>
            !contributions.some((previous) => previous.article === line.article && previous.at === line.at),
        );
        contributions = [...contributions, ...otherStock];
        incoming = [
          ...incoming,
          ...otherStock.map((line) => ({ article: line.article, quantity: line.quantity, unitCost: 0 })),
        ];
        inventoryOriginalAt = at;
        moveImmediate = true;
      }
    }
    if (action === 'to_purchase' && nextExpense) {
      const items = linesForPurchase(state, target.items, nextExpense.amount);
      incoming = items;
      // A given payment can be converted again after a later reversal. Each purchase has its own ID.
      const purchaseId = eventId(
        { id: referenceId },
        'expense-purchase:' + ((nextExpense.correctionVersion ?? 0) + 1),
      );
      nextPurchase = {
        id: purchaseId,
        by: nextExpense.by,
        at: originalAt,
        businessDate,
        supplier: nextExpense.supplier,
        supplierId: nextExpense.supplierId,
        description: nextExpense.description,
        from: 'Tarazá',
        status: 'received',
        items,
        expenseId: nextExpense.id,
        directPurchase: true,
        notes: nextExpense.notes,
        evidenceId: nextExpense.evidenceId,
      };
      nextExpense.shipmentId = purchaseId;
    }
  }

  const reimbursements = state.transfers.filter(
    (transfer) =>
      transfer.expenseId === expense?.id &&
      transfer.type === 'reimbursement' &&
      transfer.status !== 'cancelled',
  );
  const reimbursementChanged =
    !!expense &&
    !!nextExpense &&
    (expense.source !== nextExpense.source || expense.amount !== nextExpense.amount || action === 'void');
  if (reimbursementChanged)
    assert(
      reimbursements.every((transfer) => transfer.status === 'requested' && !transfer.executedAt),
      'El reembolso ya salió. Primero concilia su devolución.',
    );

  const inventory: Record<string, number> = {};
  for (const { article, quantity } of contributions)
    inventory[article] = (inventory[article] ?? 0) - quantity;
  for (const { article, quantity } of incoming) inventory[article] = (inventory[article] ?? 0) + quantity;
  const before = {
    expense: expense ?? null,
    purchase: purchase ?? null,
    inventory: {},
    reimbursement: reimbursements,
  };
  const after = {
    expense: nextExpense ?? null,
    purchase: nextPurchase ?? null,
    inventory,
    reimbursement: reimbursements,
  };
  assert(JSON.stringify(before) !== JSON.stringify(after), 'No hay cambios para guardar.');
  if (nextExpense) {
    nextExpense.correctionVersion = (expense?.correctionVersion ?? 0) + 1;
    nextExpense.businessDate = businessDate;
  }
  if (nextPurchase) nextPurchase.correctionVersion = (purchase?.correctionVersion ?? 0) + 1;
  return {
    action,
    referenceId,
    reason,
    businessDate,
    originalAt,
    expense,
    purchase,
    nextExpense,
    nextPurchase,
    inventory,
    contributions,
    incoming,
    inventoryOriginalAt,
    receptionDates,
    preserveReceptionDates,
    receiptAdditions,
    additionalToConfirm,
    moveImmediate,
    reimbursements,
    reimbursementChanged,
    before,
    after,
  };
}

type Plan = ReturnType<typeof planExpenseCorrection>;

export function expenseCorrectionCanApprove(state: State, actorId: string, plan: Plan) {
  return [plan.expense, plan.nextExpense].every(
    (expense) => !expense || expenseCustodianId(state, expense) !== actorId,
  );
}

export function hasExpenseInventoryChange(plan: Plan) {
  return !!(plan.incoming.length || plan.contributions.length);
}

export function canChooseExpenseInventoryTiming(plan: Plan) {
  return !plan.moveImmediate && !plan.preserveReceptionDates && !!plan.incoming.length;
}

export function expenseStockChanges(plan: Plan, timing: ExpenseInventoryTiming, at?: string) {
  if (!canChooseExpenseInventoryTiming(plan)) timing = 'original';
  const replace = plan.action === 'edit';
  const remove =
    replace || timing === 'original' || at
      ? plan.contributions.map((row) => ({
          ...row,
          at: replace || timing === 'original' ? row.at : at!,
          quantity: -row.quantity,
          reason: 'purchase_reversal',
        }))
      : [];
  if (plan.receiptAdditions)
    return [...remove, ...plan.receiptAdditions.map((row) => ({ ...row, reason: 'expense_purchase' }))];
  const add =
    timing === 'original' || at
      ? plan.incoming.flatMap(({ article, quantity }) => {
          const matching = plan.contributions.filter((row) => row.article === article);
          const dates =
            timing === 'original' && !plan.moveImmediate
              ? matching.length
                ? matching
                : plan.receptionDates
              : [];
          if (!dates.length)
            return [
              {
                article,
                quantity,
                at: timing === 'original' ? plan.inventoryOriginalAt : at!,
                reason: 'expense_purchase',
              },
            ];
          const weight = dates.reduce((sum, date) => sum + date.quantity, 0);
          const fractional = article.startsWith('liquid:');
          const allocated = dates.map((date, index) => {
            const proportion = index === dates.length - 1 ? 0 : (quantity * date.quantity) / weight;
            return {
              article,
              quantity: fractional ? proportion : Math.floor(proportion),
              at: date.at,
              reason: 'expense_purchase',
            };
          });
          allocated.at(-1)!.quantity = quantity - allocated.reduce((sum, row) => sum + row.quantity, 0);
          return allocated.filter((row) => row.quantity > 1e-7);
        })
      : [];
  return [...remove, ...add];
}

export function expenseCountEffects(
  state: State,
  plan: Plan,
  timing: ExpenseInventoryTiming = 'original',
  undoAdjustment = true,
) {
  const movements = expenseStockChanges(plan, timing);
  if (!movements.length) return [];
  const compensations = undoAdjustment ? purchaseAdjustmentCompensations(state, movements) : [];
  const latestClosing = new Map<string, Count>();
  for (const count of state.counts)
    if (count.kind === 'closing' && count.shiftId) latestClosing.set(count.shiftId, count);
  return state.counts
    .filter(
      (count) => count.kind !== 'closing' || !count.shiftId || latestClosing.get(count.shiftId) === count,
    )
    .flatMap((count) => {
      const at = count.cutoffAt ?? count.at;
      const cutoff = Date.parse(at);
      const deltas = new Map<string, number>();
      for (const row of movements) {
        if (Date.parse(row.at) > cutoff || !Object.hasOwn(count.items, row.article)) continue;
        deltas.set(row.article, (deltas.get(row.article) ?? 0) + row.quantity);
      }
      for (const row of compensations) {
        const article = row.adjustment.article;
        if (
          Date.parse(row.at) >= cutoff ||
          !Object.hasOwn(count.items, article) ||
          !countSawPurchaseAdjustment(count, row.adjustment, new Set(count.stockEventIds))
        )
          continue;
        deltas.set(article, (deltas.get(article) ?? 0) + row.quantity);
      }
      if (!deltas.size) return [];
      const previous = purchaseAdjustedCount(state, count);
      return [...deltas].flatMap(([article, delta]) => {
        if (Math.abs(delta) < 1e-7) return [];
        const before =
          previous.differences?.[article] ?? count.items[article] - (previous.expectedItems?.[article] ?? 0);
        return [{ countId: count.id, kind: count.kind, at, article, before, after: before - delta }];
      });
    })
    .sort(
      (a, b) =>
        a.at.localeCompare(b.at) || a.countId.localeCompare(b.countId) || a.article.localeCompare(b.article),
    );
}

export function negativePurchaseBalances(
  state: State,
  plan: Plan,
  timing: ExpenseInventoryTiming,
  now: string,
) {
  const moves = expenseStockChanges(plan, timing, now);
  return [...new Set(moves.map((row) => row.article))].flatMap((article) => {
    const changes = moves.filter((row) => row.article === article);
    const earliest = changes.map((row) => row.at).sort()[0];
    const dates = new Set([
      ...changes.map((row) => row.at),
      ...state.stock.filter((row) => row.article === article && row.at >= earliest).map((row) => row.at),
    ]);
    for (const at of [...dates].sort()) {
      const before = stockBalances(state, at)[article] ?? 0;
      const after =
        before + changes.filter((row) => row.at <= at).reduce((sum, row) => sum + row.quantity, 0);
      if (after < -1e-7 && after < before) return [{ article, at, balance: after }];
    }
    return [];
  });
}

function purchaseEventsAfterCount(state: State, count: Count) {
  const cutoff = Date.parse(count.cutoffAt ?? count.at);
  const seenAt = Date.parse(count.receivedAt ?? count.at);
  const included = new Set(count.stockEventIds);
  const stock = new Map(state.stock.map((row) => [row.id, row]));
  return state.stock.filter((row) => {
    const compensation = row.reason === 'purchase_count_compensation';
    const original = compensation && row.adjustmentId ? stock.get(row.adjustmentId) : undefined;
    if (original && !countSawPurchaseAdjustment(count, original, included)) return false;
    return (
      Object.hasOwn(count.items, row.article) &&
      isHistoricalPurchaseMovement(row) &&
      (compensation ? Date.parse(row.at) < cutoff : Date.parse(row.at) <= cutoff) &&
      Date.parse(row.recordedAt ?? row.at) >= seenAt &&
      !included.has(row.eventId)
    );
  });
}

function countSawPurchaseAdjustment(count: Count, original: StockMovement, included: Set<string>) {
  return count.stockEventIds
    ? included.has(original.eventId)
    : Date.parse(original.at) <= Date.parse(count.cutoffAt ?? count.at);
}

export function purchaseAdjustedCount(state: State, count: Count) {
  const events = purchaseEventsAfterCount(state, count);
  if (!events.length) return count;
  const expectedItems = { ...count.expectedItems };
  const differences = { ...count.differences };
  for (const { article, quantity } of events) {
    const counted = count.items[article];
    expectedItems[article] = (expectedItems[article] ?? counted - (differences[article] ?? 0)) + quantity;
    differences[article] = counted - expectedItems[article];
  }
  return {
    ...count,
    expectedItems,
    differences,
    stockEventIds: [...new Set([...(count.stockEventIds ?? []), ...events.map((row) => row.eventId)])],
  };
}

function activeCashShift(expense?: Expense) {
  return expense?.source === 'cash' && ['approved', 'pending'].includes(expense.status)
    ? expense.shiftId
    : undefined;
}

export function expenseMoneyEffects(state: State, plan: Plan) {
  const { expense, nextExpense } = plan;
  const subtract = (entry?: Expense) => (entry && expensePaid(entry) ? entry.amount : 0);
  const accounts = new Set([expense?.locationId, nextExpense?.locationId].filter((id): id is string => !!id));
  const shifts = new Set(
    [activeCashShift(expense), activeCashShift(nextExpense)].filter((id): id is string => !!id),
  );
  return [
    ...[...accounts].map((id) => {
      const before = locationBalance(state, id);
      return {
        id,
        label: state.locations.find((row) => row.id === id)?.name ?? 'Cuenta',
        before,
        after:
          before +
          (expense?.locationId === id ? subtract(expense) : 0) -
          (nextExpense?.locationId === id ? subtract(nextExpense) : 0),
      };
    }),
    ...[...shifts].map((id) => {
      const shift = state.shifts.find((row) => row.id === id);
      const before =
        cashExpected(state, id) -
        pendingCashExpenses(state, id)
          .filter((item) => !expensePaid(item))
          .reduce((sum, expense) => sum + expense.amount, 0);
      return {
        id,
        label: 'Efectivo esperado · ' + (shift?.businessDate ?? shift?.openedAt?.slice(0, 10) ?? 'Turno'),
        before,
        after:
          before +
          (activeCashShift(expense) === id ? expense!.amount : 0) -
          (activeCashShift(nextExpense) === id ? nextExpense!.amount : 0),
      };
    }),
  ];
}

export function applyExpenseCorrection(ctx: V4Context) {
  const { state, command, actor, at } = ctx;
  assert(
    actor.role === 'admin' && actor.online,
    'La corrección requiere un administrador con conexión.',
    'FORBIDDEN',
  );
  const plan = planExpenseCorrection(state, command.payload, at);
  const timing = ctx.expenseInventoryTiming ?? 'original';
  const { expense, nextExpense, purchase, nextPurchase } = plan;
  if (ctx.expenseInventoryTiming) {
    assert(expenseCorrectionCanApprove(state, actor.id, plan), expenseCustodianMessage, 'FORBIDDEN');
    const effects = expenseCountEffects(state, plan, timing, ctx.expenseUndoAdjustment !== false);
    if (
      effects.length ||
      (ctx.expenseCountEffects !== undefined && timing === 'original') ||
      (plan.action === 'edit' && plan.contributions.length)
    )
      assert(
        JSON.stringify(ctx.expenseCountEffects) === JSON.stringify(effects),
        'Los arqueos cambiaron. Actualiza la vista previa antes de aprobar.',
      );
  }
  const moneyEffects = expenseMoneyEffects(state, plan);
  if (nextExpense)
    state.expenses = state.expenses.map((row) => (row.id === nextExpense.id ? nextExpense : row));
  if (nextPurchase) {
    if (purchase)
      state.shipments = state.shipments.map((row) => (row.id === purchase.id ? nextPurchase : row));
    else state.shipments.push(nextPurchase);
  }
  if (plan.reimbursementChanged) {
    for (const transfer of plan.reimbursements) {
      if (nextExpense?.status === 'approved' && nextExpense.source === 'personal')
        transfer.amount = nextExpense.amount;
      else {
        transfer.status = 'cancelled';
        transfer.cancellation = { at, by: actor.id, notes: plan.reason };
      }
    }
    if (
      !plan.reimbursements.length &&
      nextExpense?.status === 'approved' &&
      nextExpense.source === 'personal'
    ) {
      state.transfers.push({
        id: eventId(command, 'correction-reimbursement'),
        by: actor.id,
        recipientId: nextExpense.by,
        from: 'treasury',
        to: 'personal',
        amount: nextExpense.amount,
        status: 'requested',
        at,
        type: 'reimbursement',
        votes: [],
        expenseId: nextExpense.id,
        notes: 'Reembolso tras corrección aprobada',
      });
    }
  }
  const stockChanges = expenseStockChanges(plan, timing, at);
  if (ctx.expenseUndoAdjustment !== false) compensatePurchaseStock(ctx, stockChanges, plan.referenceId);
  for (const [index, movement] of stockChanges.entries()) {
    const previous = state.stock.length;
    v4Move(
      { ...ctx, at: movement.at },
      movement.article,
      movement.quantity,
      movement.reason,
      nextPurchase!.id,
      String(index),
    );
    if (state.stock.length > previous) state.stock.at(-1)!.recordedAt = at;
  }
  for (const shift of state.shifts) {
    const effect = moneyEffects.find((item) => item.id === shift.id && item.before !== item.after);
    if (!effect || !['closed', 'provisional'].includes(shift.status)) continue;
    if (
      shift.closingReview?.status === 'approved' &&
      expense?.shiftId === shift.id &&
      effect.after > effect.before
    ) {
      recordCashExpenseCorrection(
        ctx,
        expense,
        effect.after - effect.before,
        purchase ? 'Corrección de compra' : 'Corrección de gasto',
      );
      continue;
    }
    const count =
      shift.v4Reviews?.filter((review) => review.status === 'approved').at(-1)?.count ??
      state.counts.find((row) => row.id === shift.closingReview?.countId || row.id === shift.closingCountId);
    if (count?.cash == null) continue;
    const expected = cashExpected(state, shift.id, count.cutoffAt ?? count.at);
    (shift.cashCorrections ??= []).push({
      at,
      eventId: command.id,
      by: actor.id,
      expenseId: expense?.id,
      expected,
      difference: count.cash - expected,
    });
  }
  return { referenceId: plan.referenceId, message: 'Corrección de compra o gasto aplicada.' };
}
