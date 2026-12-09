import { expenseCustodianId, expenseCustodianMessage } from './access.ts';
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
import { canLinkLogistics, expenseParts } from './expense-parts.ts';
import { correctPayrollDays, isPayrollCategory, payrollLineTotal } from './payroll.ts';
import { v4Move, v4Note, type V4Context } from './v4-runtime.ts';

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

export function distributePurchaseAmount(
  lines: (ShipmentLine & { fixedAmount?: number })[],
  total: number,
  original: ShipmentLine[],
) {
  const fixed = lines.reduce((sum, line) => sum + (line.fixedAmount ?? 0), 0);
  const available = total - fixed;
  const adjustable = lines.flatMap((line, index) => {
    if (line.fixedAmount !== undefined) return [];
    const prior = original.find((entry) => entry.article === line.article);
    return [
      {
        index,
        weight: BigInt(
          Math.round((prior ? purchaseLineAmount(prior) : purchaseLineAmount(line)) * 1_000_000),
        ),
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
  const result: { adjustment: StockMovement; quantity: number }[] = [];
  const outstanding = new Map<string, number>();
  const effective = movements.toSorted((a, b) => a.at.localeCompare(b.at));
  let index = 0;
  for (const adjustment of state.stock
    .filter((row) => reasons.has(row.reason))
    .toSorted((a, b) => a.at.localeCompare(b.at))) {
    const proposal = state.shifts
      .flatMap((shift) => shift.v4Reviews ?? [])
      .find((row) => row.id === adjustment.referenceId);
    const count = state.counts.find(
      (row) => row.id === (proposal?.employeeCountId ?? adjustment.referenceId),
    );
    const cutoff = count?.cutoffAt ?? count?.at ?? adjustment.at;
    // The movement can be recorded long after the count it adjusted.
    const amount = effective
      .filter((row) => row.article === adjustment.article && row.at <= cutoff)
      .reduce((sum, row) => sum + row.quantity, 0);
    const wanted = amount - (outstanding.get(adjustment.article) ?? 0);
    if (!wanted || Math.sign(wanted) !== Math.sign(adjustment.quantity)) continue;
    const magnitude = Math.min(
      Math.abs(wanted),
      Math.max(0, Math.abs(adjustment.quantity) - (compensated.get(adjustment.id) ?? 0)),
    );
    if (!magnitude) continue;
    const applied = Math.sign(wanted) * magnitude;
    outstanding.set(adjustment.article, (outstanding.get(adjustment.article) ?? 0) + applied);
    result[index++] = { adjustment, quantity: -applied };
  }
  return result;
}

export function compensatePurchaseStock(ctx: V4Context, movements: PurchaseStock[], referenceId: string) {
  for (const { adjustment, quantity } of purchaseAdjustmentCompensations(ctx.state, movements)) {
    v4Move(ctx, adjustment.article, quantity, 'purchase_count_compensation', referenceId, adjustment.id);
    ctx.state.stock.at(-1)!.adjustmentId = adjustment.id;
  }
}

export function isPurchaseStock(reason: string) {
  return reason === 'expense_purchase' || reason === 'purchase_reversal';
}

export function purchaseContributions(state: State, purchase: Shipment) {
  const receipts = new Set(
    state.receipts.filter((receipt) => receipt.shipmentId === purchase.id).map((receipt) => receipt.id),
  );
  const byDate = new Map<string, PurchaseStock>();
  for (const row of state.stock) {
    if (!(
      (isPurchaseStock(row.reason) && row.referenceId === purchase.id) ||
      (['receipt', 'receipt_correction'].includes(row.reason) && receipts.has(row.referenceId))
    ))
      continue;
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

export function canEditPurchaseItems(state: State, purchase: Shipment) {
  if (purchase.directPurchase || purchase.inventoryReplaced) return true;
  const receipts = state.receipts.filter((receipt) => receipt.shipmentId === purchase.id);
  if (purchase.status === 'in_transit') return !receipts.length;
  return (
    purchase.status === 'received' &&
    receipts.length > 0 &&
    receipts.every((receipt) =>
      Object.entries(receipt.damaged).every(
        ([article, damaged]) =>
          (!damaged && receipt.missing?.[article] !== 'lost') || !!receipt.reviewed?.[article],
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
  if (
    previous.length &&
    (lines.some((line) => line.fixedAmount !== undefined) ||
      lines.reduce((sum, line) => sum + purchaseLineAmount(line), 0) !== total)
  )
    return distributePurchaseAmount(lines, total, previous);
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
  let moveImmediate = false;

  if (shouldVoidPurchase)
    assert(
      state.receipts
        .filter((receipt) => receipt.shipmentId === shouldVoidPurchase.id)
        .every((receipt) =>
          Object.keys(receipt.items).every(
            (article) =>
              (!(receipt.damaged[article] > 0) && receipt.missing?.[article] !== 'lost') ||
              receipt.reviewed?.[article],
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
      const notes = target.notes === undefined ? prior.notes : shortText(target.notes, 'Detalle', 1500, true);
      const evidenceId = target.evidenceId === null ? undefined : (target.evidenceId ?? prior.evidenceId);
      assert(
        evidenceId === undefined ||
          (typeof evidenceId === 'string' &&
            (evidenceId === prior.evidenceId ||
              state.attachments.some((item) => item.id === evidenceId && item.status === 'uploaded'))),
        'Foto no disponible.',
      );
      if (nextPurchase) Object.assign(nextPurchase, { at, supplier, notes, evidenceId, businessDate });
      if (nextExpense && expense) {
        Object.assign(nextExpense, { at, supplier, notes, evidenceId });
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
        if (source === 'treasury')
          assert(
            state.locations.some(
              (row) => row.id === locationId && (row.active || row.id === expense.locationId),
            ),
            'Selecciona la cuenta que pagó.',
          );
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
          if (purchase.status === 'received' && (removed.size || added.length)) {
            const entryStock = purchaseContributions(state, purchase);
            contributions = entryStock.filter((row) => removed.has(row.article));
            if (purchase.inventoryReplaced || purchase.directPurchase) {
              assert(
                contributions.length || !removed.size,
                'No se encontraron los artículos anteriores en el inventario.',
              );
            }
            incoming = added.flatMap((line) => {
              const original = purchase.items.find((item) => item.article === line.article);
              const received = entryStock
                .filter((row) => row.article === line.article)
                .reduce((sum, row) => sum + row.quantity, 0);
              const missing = original ? Math.max(0, original.quantity - received) : 0;
              const quantity = Math.max(0, line.quantity - missing);
              return quantity ? [{ ...line, quantity }] : [];
            });
            inventoryOriginalAt = contributions[0]?.at ?? entryStock[0]?.at ?? purchase.at;
            const byDate = new Map<string, number>();
            for (const row of contributions.length ? contributions : entryStock)
              byDate.set(row.at, (byDate.get(row.at) ?? 0) + row.quantity);
            receptionDates = [...byDate].map(([date, quantity]) => ({ at: date, quantity }));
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

export function expenseStockChanges(plan: Plan, timing: ExpenseInventoryTiming, at?: string) {
  if (plan.moveImmediate || (plan.action === 'edit' && !plan.incoming.length)) timing = 'original';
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
          let remaining = quantity;
          return dates
            .map((date, index) => {
              const part =
                index === dates.length - 1
                  ? remaining
                  : article.startsWith('liquid:')
                    ? (quantity * date.quantity) / weight
                    : Math.floor((quantity * date.quantity) / weight);
              remaining -= part;
              return { article, quantity: part, at: date.at, reason: 'expense_purchase' };
            })
            .filter((row) => row.quantity > 0);
        })
      : [];
  return [...remove, ...add];
}

export function expenseCountEffects(state: State, plan: Plan, timing: ExpenseInventoryTiming = 'original') {
  const movements = expenseStockChanges(plan, timing);
  if (!movements.length) return [];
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
  return state.stock.filter(
    (row) =>
      Object.hasOwn(count.items, row.article) &&
      (isPurchaseStock(row.reason) ||
        (row.reason === 'receipt' && !!row.recordedAt && row.recordedAt > row.at)) &&
      Date.parse(row.at) <= cutoff &&
      Date.parse(row.recordedAt ?? row.at) >= seenAt &&
      !included.has(row.eventId),
  );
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
  const subtract = (entry?: Expense) => (entry?.status === 'approved' ? entry.amount : 0);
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
        pendingCashExpenses(state, id).reduce((sum, expense) => sum + expense.amount, 0);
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
    const effects = expenseCountEffects(state, plan, timing);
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
