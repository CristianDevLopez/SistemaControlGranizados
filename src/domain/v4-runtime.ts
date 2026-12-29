import { canLinkLogistics, expenseParts } from './expense-parts.ts';
import { configurePurchases, logSupplierDownload } from './purchase-commands.ts';
import { applyInventoryV5, openCandyPackage, presentations } from './v5-inventory.ts';
import { assertRenamedArticleName } from './article-names.ts';
import { compareRecordedOrder, matchingSyncRequests, markSyncMatched } from './sync-reconciliation.ts';
import {
  assert,
  articles,
  applyCommand,
  syncOrderId,
  cashExpected,
  eventId,
  money,
  quantity,
  stockBalances,
} from './engine.ts';
import { hasPermission, isShiftCashier, commandPermission } from './access.ts';
import { candies, candyRecipe, additionRecipe, componentCost, expenseCategories } from './v4-catalog.ts';
import type { Actor, Command, Count, Order, State } from './types.ts';
import type { Merma } from './v4-types.ts';
import { coverTurnShortage, currentMerma, inLossPeriod } from './mermas.ts';
import { closingProposal, resolveClosing, postClosingReview } from './v4-closing.ts';
import { processLiquidAlerts, resolveLiquidAlert, resolveLiquidAlertWithReading } from './liquid-alerts.ts';
import { applyOpeningVoid } from './opening-void.ts';
import { cancelShift } from './cancel-shift.ts';
import { startAbsentClosing } from './absent-closing.ts';
import {
  applyExpenseCorrection,
  compensatePurchaseStock,
  purchaseAdjustedCount,
  type ExpenseInventoryTiming,
} from './expense-correction.ts';
import { isPayrollCategory } from './payroll.ts';
import { resolveSupplySurplus } from './supply-consumption.ts';
import { inventoryCountedAfter } from './turn-correction.ts';
import { lossCostBreakdown, revalueCurrentMonthLosses, totalLossCost } from './loss-valuation.ts';
import { pendingVoidCash } from './pending-void.ts';
import { countAlreadyAdjusted, surplusChoices } from './loss-surplus.ts';
import { canReclassifyServedLoss, mermaDate } from './mermas.ts';
import { cleanReceiptReview, receiptIssues, receiptLineReview } from './receipt-review.ts';

export type V4Context = {
  state: State;
  command: Command;
  actor: Actor;
  at: string;
  /** Internal second-admin execution of a previously staged closing proposal. */
  approvedClosing?: boolean;
  openingSurplus?: { id: string; article: string; quantity: number };
  expenseInventoryTiming?: ExpenseInventoryTiming;
  expenseCountEffects?: unknown;
  expenseUndoAdjustment?: boolean;
};
export function v4Note(value: unknown) {
  assert(
    typeof value === 'string' && value.trim().length > 0 && value.length <= 1500,
    'Escribe un motivo de hasta 1500 caracteres.',
  );
  return value.trim();
}
export function v4Move(
  ctx: V4Context,
  article: string,
  amount: number,
  reason: string,
  referenceId: string,
  tag = '',
) {
  if (Math.abs(amount) < 0.0000001) return;
  assert(Number.isFinite(amount), 'Cantidad inválida.');
  assert(
    articles(ctx.state).some((a) => a.id === article) ||
      (reason === 'purchase_reversal' && ctx.state.stock.some((entry) => entry.article === article)),
    'Artículo desconocido.',
  );
  ctx.state.stock.push({
    id: eventId(ctx.command, ['v4', reason, referenceId, article, tag].join(':')),
    article,
    quantity: amount,
    reason,
    referenceId,
    at: ctx.at,
    by: ctx.actor.id,
    eventId: ctx.command.id,
  });
}
export function v4Notify(ctx: V4Context, type: string, text: string, referenceId?: string) {
  ctx.state.notifications.push({
    id: eventId(ctx.command, 'v4:notice:' + type + ':' + (referenceId ?? '')),
    channel: type.includes('gasto') ? 'gastos' : type.includes('traslado') ? 'transferencias' : 'mermas',
    type,
    text,
    referenceId,
    at: ctx.at,
    status: 'pending',
    attempts: 0,
  });
}
export function addMerma(
  ctx: V4Context,
  data: Omit<Merma, 'state' | 'recoveries' | 'history'>,
  lossNote?: string,
) {
  const id = eventId(ctx.command, 'merma:' + data.sourceId + ':' + data.article);
  const recorded = ctx.state.requests.find((r) => r.id === id);
  if (recorded) return recorded.merma;
  const costBreakdown =
    data.costBreakdown ??
    (data.receiptId
      ? {
          [data.article]: {
            quantity: data.quantity,
            unitCost: data.unitCost,
            source: data.unitCost > 0 ? ('real' as const) : ('missing' as const),
          },
        }
      : !data.orderId && !data.paymentId
        ? lossCostBreakdown(
            ctx.state,
            { [data.article]: data.quantity, ...data.components },
            data.accountingAt ?? ctx.at,
          )
        : undefined);
  const merma: Merma = {
    ...data,
    ...(costBreakdown && {
      costBreakdown,
      unitCost: totalLossCost(costBreakdown) / data.quantity,
      costMissing: Object.values(costBreakdown).some((item) => item.source === 'missing'),
    }),
    state: lossNote === undefined ? 'open' : 'lost',
    recoveries: [],
    history: [
      {
        by: ctx.actor.id,
        at: ctx.at,
        notes: lossNote === undefined ? 'Registrada' : `Cerrada como pérdida · ${lossNote}`,
      },
    ],
  };
  ctx.state.requests.push({
    id,
    type: 'difference',
    by: ctx.actor.id,
    at: ctx.at,
    status: 'approved',
    notes: 'Merma de ' + data.type,
    merma,
  });
  return merma;
}
function updateCashLoss(ctx: V4Context, loss: Merma, quantity: number, notes: string) {
  loss.quantity = quantity;
  const cashCost = loss.costBreakdown?.cash;
  if (cashCost) cashCost.quantity = quantity;
  loss.superseded = quantity === 0;
  // Una pérdida cerrada como «No se puede recuperar» sigue cerrada mientras quede faltante.
  loss.state =
    quantity <= loss.recoveries.reduce((sum, row) => sum + row.quantity, 0)
      ? 'reconciled'
      : loss.state === 'lost'
        ? 'lost'
        : 'open';
  loss.history.push({ by: ctx.actor.id, at: ctx.at, notes });
}

export function servedCupLoss(state: State, count: Count, article: string, cups: number, at = count.at) {
  const size = state.sizes.find((s) => article === 'cup:' + s.id);
  if (!size || cups <= 0) return undefined;
  const flavors = state.flavors.filter((f) => f.active);
  const ouncesPerFlavor = size.ounces / Math.max(1, flavors.length);
  const recipe = count.candyRecipes?.[size.id] ?? candyRecipe(state, size.id);
  const components: Record<string, number> = Object.fromEntries([
    ...flavors.map((f) => ['liquid:' + f.id, ouncesPerFlavor * cups]),
    ...Object.entries(recipe).map(([id, n]) => [id, n * cups]),
  ]);
  const costBreakdown = lossCostBreakdown(state, { [article]: cups, ...components }, at);
  return {
    size,
    ouncesPerFlavor,
    flavorCount: flavors.length,
    hasCandy: Object.values(recipe).some((amount) => amount > 0),
    components,
    costMissing: Object.values(costBreakdown).some((cost) => cost.source === 'missing'),
    unitCost: totalLossCost(costBreakdown) / cups,
    costBreakdown,
    saleValue: size.alcoholPrice ?? size.plainPrice ?? 0,
    saleBasis: `Precio de ${size.name} ${size.alcoholPrice != null ? 'con licor' : 'sin licor'}`,
  };
}
export function unmeasuredServedComponents(
  state: State,
  count: Count,
  components: Record<string, number>,
  cutoff: string,
) {
  return Object.fromEntries(
    Object.entries(components).filter(([article]) => {
      if (inventoryCountedAfter(state, article, cutoff, false)) return false;
      if (!article.startsWith('liquid:')) return !Object.hasOwn(count.items, article);
      if (count.tankReadings?.length)
        return !count.tankReadings.some((reading) => 'liquid:' + reading.flavorId === article);
      return (
        !count.machineLevels ||
        (!Object.hasOwn(count.items, article) &&
          Object.keys(count.items).some((id) => id.startsWith('liquid:')))
      );
    }),
  );
}
export function countMermas(
  ctx: V4Context,
  count: Count,
  sourceId: string,
  closingVerification = false,
  recoverable: Record<string, boolean> = {},
) {
  const differences = { ...count.differences, ...(count.difference ? { cash: count.difference } : {}) };
  for (const [article, delta] of Object.entries(differences)) {
    if (delta >= 0) continue;
    if (
      ctx.state.settings[0].v5?.activatedAt &&
      (article.startsWith('sealed_bag:') || article.startsWith('candy_pack:'))
    )
      continue;
    const shortage =
      count.shiftId && article !== 'cash' && closingVerification
        ? coverTurnShortage(ctx.state, count.shiftId, article, -delta).uncovered
        : -delta;
    if (!shortage) continue;
    const accountingAt = count.cutoffAt ?? count.at;
    const loss = servedCupLoss(ctx.state, count, article, shortage, accountingAt);
    const components = loss?.components ?? {};
    const deductedComponents = Object.fromEntries(
      Object.entries(components).filter(([key]) => !count.machineLevels || !key.startsWith('liquid:')),
    );
    for (const [key, value] of Object.entries(deductedComponents))
      v4Move(ctx, key, -value, 'merma_served', sourceId, article);
    const cost = loss?.unitCost ?? (article === 'cash' ? 1 : componentCost(ctx.state, article, count.at));
    addMerma(
      ctx,
      {
        type: article === 'cash' ? 'Efectivo' : 'Cierre',
        article,
        quantity: shortage,
        costMissing: loss?.costMissing ?? cost === null,
        unitCost: cost ?? 0,
        saleValue: article === 'cash' ? 1 : (loss?.saleValue ?? 0),
        shiftId: count.shiftId,
        sourceId,
        components,
        accountingAt,
        ...(loss && { deductedComponents, costBreakdown: loss.costBreakdown, saleBasis: loss.saleBasis }),
      },
      recoverable[article] === false ? count.notes : undefined,
    );
  }
}
function orderCandy(state: State, order?: Order) {
  const result: Record<string, number> = {};
  if (!order || order.voidInventoryRestoredAt || order.status === 'cancelled') return result;
  const add = (recipe: Record<string, number>, n: number) =>
    Object.entries(recipe).forEach(([id, q]) => (result[id] = (result[id] ?? 0) + q * n));
  for (const line of order.lines)
    add(
      line.candyRecipe ?? candyRecipe(state, line.sizeId),
      Math.max(
        line.delivered,
        order.status === 'paid' || order.status === 'void_requested' ? line.quantity : 0,
      ),
    );
  if (order.status === 'paid' || order.status === 'void_requested') {
    if (order.additionConsumption) add(order.additionConsumption, 1);
    else
      for (const addition of order.additions ?? [])
        add(additionRecipe(state, addition.id), addition.quantity);
  }
  if (order.inventoryTransferred && order.replacesId) {
    const previous = state.orders.find((o) => o.id === order.replacesId);
    if (previous)
      for (const [id, q] of Object.entries(orderCandy(state, previous)))
        result[id] = Math.max(0, (result[id] ?? 0) - q);
  }
  return result;
}
function indexOrders(state: State) {
  const orders = new Map<string, Order>();
  for (const order of state.orders) if (!orders.has(order.id)) orders.set(order.id, order);
  return orders;
}

export function applyV4OrderCandy(before: State, ctx: V4Context, previousOrders = indexOrders(before)) {
  const { state, command, at } = ctx;
  for (const order of state.orders) {
    const old = previousOrders.get(order.id);
    if (JSON.stringify(old) === JSON.stringify(order)) continue;
    for (const line of order.lines)
      if (line.delivered || order.status === 'paid')
        line.candyRecipe ??= structuredClone(candyRecipe(state, line.sizeId));
    if (order.status === 'paid' && !order.additionConsumption) {
      order.additionConsumption = {};
      for (const a of order.additions ?? [])
        for (const [id, q] of Object.entries(additionRecipe(state, a.id)))
          order.additionConsumption[id] = (order.additionConsumption[id] ?? 0) + q * a.quantity;
    }
    if (!(command.type === 'v4' && command.payload.action === 'closing_resolve')) {
      const priorUsage = orderCandy(before, old),
        nextUsage = orderCandy(state, order);
      const consumed = old?.candyConsumption ?? {};
      const nextConsumption: Record<string, number> = {};
      for (const id of new Set([
        ...Object.keys(consumed),
        ...Object.keys(priorUsage),
        ...Object.keys(nextUsage),
      ])) {
        nextConsumption[id] = Math.max(0, (consumed[id] ?? 0) + (nextUsage[id] ?? 0) - (priorUsage[id] ?? 0));
        v4Move(ctx, id, (consumed[id] ?? 0) - nextConsumption[id], 'candy_sale', order.id);
        const movement = state.stock.at(-1);
        if (movement?.eventId === command.id && movement.article === id && movement.reason === 'candy_sale') {
          const portions = (o: Order | undefined) =>
            o
              ? o.lines.reduce(
                  (n, l) =>
                    n +
                    ((l.candyRecipe ?? candyRecipe(state, l.sizeId))[id] > 0
                      ? Math.max(l.delivered, ['paid', 'void_requested'].includes(o.status) ? l.quantity : 0)
                      : 0),
                  0,
                ) +
                (o.additions ?? []).reduce(
                  (n, a) => n + (additionRecipe(state, a.id)[id] > 0 ? a.quantity : 0),
                  0,
                )
              : 0;
          movement.soldPortions = portions(order) - portions(old);
        }
      }
      order.candyConsumption = nextConsumption;
    }
    if (order.status === 'paid' && old?.status !== 'paid')
      order.componentCosts ??= Object.fromEntries(
        articles(state).map((a) => [a.id, componentCost(state, a.id, order.paidAt ?? at)]),
      );
  }
}

export function finishV4(before: State, state: State, command: Command, actor: Actor, at: string) {
  const staged =
    command.type === 'v4' && command.payload.action === 'closing_resolve' && command.payload.approve === true
      ? before.shifts.find((shift) => shift.id === command.payload.shiftId)?.v4Reviews?.at(-1)
      : undefined;
  if (
    !state.settings[0].v4Enabled ||
    before.audit.some((a) => a.eventId === command.id) ||
    (command.type === 'v4' && command.payload.action === 'sync_reregister') ||
    (staged?.stagedCommand && !staged.turnCorrection)
  )
    return;
  const ctx = { state, command, actor, at };
  if (command.type === 'v4' && command.payload.action === 'review_receipt') {
    const audit = state.audit.find((item) => item.eventId === command.id);
    if (audit) {
      const { receiptId, article, good, notes } = command.payload;
      audit.referenceId = String(receiptId);
      audit.detail = 'Recepción revisada · ' + v4Note(notes);
      audit.receiptReview = {
        receiptId: String(receiptId),
        article: String(article),
        good: Number(good ?? 0),
        notes: v4Note(notes),
      };
    }
  }
  const previousOrders = indexOrders(before);
  if (!staged?.turnCorrection) applyV4OrderCandy(before, ctx, previousOrders);
  if (
    JSON.stringify(before.shipments) !== JSON.stringify(state.shipments) ||
    JSON.stringify(before.expenses.map((expense) => expense.status)) !==
      JSON.stringify(state.expenses.map((expense) => expense.status)) ||
    JSON.stringify(before.settings[0].v5?.presentations) !==
      JSON.stringify(state.settings[0].v5?.presentations)
  )
    revalueCurrentMonthLosses(before, state, at, actor.id);
  for (const request of state.requests.filter(
    (r) =>
      r.reportedLoss &&
      r.status === 'approved' &&
      before.requests.find((old) => old.id === r.id)?.status !== 'approved',
  )) {
    const loss = request.reportedLoss!;
    for (const [article, n] of Object.entries(loss.components))
      addMerma(
        ctx,
        {
          type: 'Reportadas',
          article,
          quantity: n,
          unitCost: loss.unitCosts[article] ?? 0,
          costMissing: loss.costMissing,
          saleValue: article === loss.saleArticle ? (loss.saleValue ?? 0) : 0,
          ...(article === loss.saleArticle && { saleBasis: loss.saleBasis }),
          accountingAt: loss.occurredAt ?? loss.until,
          sourceId: request.id,
          reportedLossId: request.id,
          shiftId: request.referenceId,
        },
        command.payload.recoverable === true ? undefined : loss.notes || loss.reason,
      );
  }
  for (const order of state.orders.filter(
    (o) => o.status === 'voided' && o.resolvedAt === at && previousOrders.get(o.id)?.status !== 'voided',
  )) {
    const shift = state.shifts.find((s) => s.id === order.shiftId && s.status === 'closed');
    const count = state.counts.find((c) => c.id === (shift?.closingReview?.countId ?? shift?.closingCountId));
    if (!shift || !count || count.cash === undefined) continue;
    // Las otras anulaciones del turno que siguen pendientes tampoco se esperan (pending-void.ts).
    const expected =
      cashExpected(state, shift.id, count.cutoffAt ?? count.at) -
      pendingVoidCash(state, shift.id, count.cutoffAt ?? count.at);
    const difference = count.cash - expected;
    (shift.cashCorrections ??= []).push({
      eventId: command.id,
      at,
      by: actor.id,
      orderId: order.id,
      expected,
      difference,
    });
    for (const request of state.requests.filter(
      (r) =>
        r.merma?.shiftId === shift.id &&
        r.merma.article === 'cash' &&
        !r.merma.superseded &&
        r.merma.sourceId === shift.v4Reviews?.at(-1)?.id,
    )) {
      updateCashLoss(
        ctx,
        request.merma!,
        Math.max(0, -difference),
        'Recalculada por anulación del pedido ' + order.number,
      );
    }
  }
  for (const shift of state.shifts) {
    const old = before.shifts.find((s) => s.id === shift.id);
    if (shift.closingReview?.inventoryVerification?.status !== 'verified') continue;
    const becameVerified = old?.closingReview?.inventoryVerification?.status === 'pending';
    const becameApproved =
      old?.v4Reviews?.at(-1)?.status === 'pending' && shift.v4Reviews?.at(-1)?.status === 'approved';
    if (!becameVerified && !becameApproved) continue;
    const proposal = shift.v4Reviews?.at(-1);
    const opening = state.counts.find((c) => c.id === shift.closingReview?.inventoryVerification?.countId);
    if (!proposal || !opening || proposal.adjust || proposal.status !== 'approved') continue;
    const verified = structuredClone(proposal.count);
    verified.difference = (verified.difference ?? 0) + (opening.difference ?? 0);
    verified.machineLevels = opening.machineLevels;
    verified.differences = Object.fromEntries(
      Object.entries(verified.differences ?? {}).map(([article, delta]) => [
        article,
        !state.settings[0].v5?.activatedAt || shift.v4EmployeeAdjusted
          ? delta + (opening.differences?.[article] ?? 0)
          : (opening.differences?.[article] ?? delta),
      ]),
    );
    const cashLoss = state.requests.find(
      (r) => r.merma?.sourceId === proposal.id && r.merma.article === 'cash' && !r.merma.superseded,
    )?.merma;
    if (cashLoss) {
      // Hueco 2: el faltante ya quedó registrado al confirmar el cierre. Se recalcula con lo que
      // encontró la apertura, sin crear otra pérdida.
      updateCashLoss(
        ctx,
        cashLoss,
        Math.max(0, -(verified.difference ?? 0)),
        'Recalculada con el conteo de apertura',
      );
      verified.difference = 0;
    }
    countMermas(ctx, verified, proposal.id, true, proposal.recoverable);
  }
  for (const transfer of state.transfers) {
    const old = before.transfers.find((t) => t.id === transfer.id);
    if (JSON.stringify(old) === JSON.stringify(transfer) || transfer.receivedAmount === undefined) continue;
    const shiftId =
      transfer.shiftId ??
      transfer.executionShiftId ??
      (transfer.from?.startsWith('cash:') ? transfer.from.slice(5) : undefined);
    if (!shiftId) continue;
    const shortage =
      transfer.status === 'cancelled' ? 0 : Math.max(0, transfer.amount - transfer.receivedAmount);
    const existing = state.requests.find(
      (r) => r.merma?.sourceId === transfer.id && r.merma.article === 'cash',
    );
    if (existing?.merma) {
      updateCashLoss(
        ctx,
        existing.merma,
        shortage,
        transfer.receiptCorrection?.notes ?? 'Recepción actualizada',
      );
    } else if (shortage > 0)
      addMerma(ctx, {
        type: 'Efectivo',
        article: 'cash',
        quantity: shortage,
        unitCost: 1,
        saleValue: 1,
        shiftId,
        sourceId: transfer.id,
      });
    if (command.type === 'confirm_transfer')
      v4Notify(
        ctx,
        'traslado_diferencias',
        transfer.receiptCorrection
          ? 'Recepción corregida · ' + transfer.receiptCorrection.notes
          : shortage
            ? 'Faltante de efectivo en recepción: $' + shortage
            : 'Recepción confirmada',
        transfer.id,
      );
  }
  for (const expense of state.expenses.filter((e) => !before.expenses.some((old) => old.id === e.id))) {
    if (expense.payroll) continue;
    const category = expenseCategories(state).find((c) => c.name === expense.category);
    if (category) {
      assert(
        actor.role === 'admin' || !category.adminOnly,
        'Esta categoría solo está disponible para administradores.',
        'FORBIDDEN',
      );
      expense.classification = structuredClone(category);
      if (category.group === 'Otros') {
        assert(
          ['Costo', 'Gasto'].includes(String(command.payload.nature)) &&
            ['Fijo', 'Variable'].includes(String(command.payload.behavior)),
          'Elige costo o gasto y fijo o variable para Otros.',
        );
        expense.classification.nature = command.payload.nature as 'Costo' | 'Gasto';
        expense.classification.behavior = command.payload.behavior as 'Fijo' | 'Variable';
      }
    }
    const ids = command.payload.shipmentIds;
    if (
      Array.isArray(ids) &&
      ids.length &&
      !expense.shipmentId &&
      canLinkLogistics(expenseParts(state, expense)[0])
    ) {
      assert(
        ids.length <= 100 &&
          ids.every((id) => state.shipments.some((s) => s.id === id && s.status !== 'voided')),
        'Envío desconocido.',
      );
      expense.shipmentIds = [...new Set(ids as string[])];
    }
  }
  for (const shift of state.shifts) {
    const previous = before.shifts.find((s) => s.id === shift.id);
    if (
      shift.status === 'closed' &&
      previous?.status !== 'closed' &&
      !shift.v4EmployeeAdjusted &&
      !state.settings[0].v5?.activatedAt
    ) {
      const count = state.counts.find((c) => c.id === shift.closingCountId);
      if (count) {
        for (const [article, delta] of Object.entries(count.differences ?? {}))
          v4Move(ctx, article, delta, 'v4_employee_count', count.id);
        shift.v4EmployeeAdjusted = true;
      }
    }
  }
  for (const request of [...state.requests]) {
    const old = before.requests.find((r) => r.id === request.id);
    if (
      request.type === 'damage' &&
      !request.reportedLoss &&
      request.status === 'approved' &&
      old?.status !== 'approved' &&
      request.article &&
      request.quantity
    )
      addMerma(
        ctx,
        {
          type: 'Daños',
          article: request.article,
          quantity: request.quantity,
          unitCost: componentCost(state, request.article, at) ?? 0,
          costMissing: componentCost(state, request.article, at) === null,
          saleValue: 0,
          sourceId: request.id,
          accountingAt: request.at,
          shiftId: request.referenceId,
        },
        command.payload.recoverable === true ? undefined : request.notes,
      );
  }
  for (const order of state.orders.filter(
    (o) => o.status === 'unpaid_incident' && previousOrders.get(o.id)?.status !== 'unpaid_incident',
  ))
    addMerma(ctx, {
      type: 'Cierre',
      article: 'cash',
      quantity: order.total,
      unitCost: 1,
      saleValue: 1,
      shiftId: order.shiftId,
      orderId: order.id,
      sourceId: order.id,
    });
  const newCounts = state.counts.filter(
    (c) => c.kind === 'closing' && !c.revisesId && !before.counts.some((old) => old.id === c.id),
  );
  for (const count of newCounts) {
    count.additionRecipes = Object.fromEntries(
      ['cintas', 'bonbon', 'chicles', 'gomitas', 'todos'].map((id) => [
        id,
        structuredClone(additionRecipe(state, id)),
      ]),
    );
    count.additionPrices = structuredClone(state.settings[0].candyPrices);
    count.candyRecipes = Object.fromEntries(
      state.sizes.map((s) => [s.id, structuredClone(candyRecipe(state, s.id))]),
    );
    const differences = [
      ...Object.entries(count.differences ?? {})
        .filter(([, n]) => n !== 0)
        .map(([id, n]) => (n > 0 ? '+' : '') + n + ' ' + (count.itemLabels?.[id] ?? id)),
      ...(count.difference ? [(count.difference > 0 ? '+' : '') + count.difference + ' COP'] : []),
    ];
    const notices = state.notifications.filter(
      (n) => !before.notifications.some((old) => old.id === n.id) && n.channel === 'mermas',
    );
    if (!notices.length)
      v4Notify(
        ctx,
        'cierre',
        'Cierre enviado · ' + (differences.join(', ') || 'sin diferencias'),
        count.shiftId,
      );
    else {
      notices[0].type = 'cierre';
      notices[0].referenceId = count.shiftId;
      notices[0].text = 'Cierre enviado · ' + (differences.join(', ') || 'sin diferencias');
    }
  }
  if (command.type === 'create_shipment' && state.shipments.at(-1)?.status === 'in_transit')
    v4Notify(
      ctx,
      'envio_creado',
      'Va en camino un envío desde ' + String(command.payload.from),
      state.shipments.at(-1)?.id,
    );
  if (
    command.type === 'submit_blind_count' &&
    command.payload.kind === 'opening' &&
    state.shifts.find((s) => s.id === command.payload.shiftId)?.blindOpening?.status === 'matched'
  )
    state.notifications = state.notifications.filter(
      (n) => before.notifications.some((old) => old.id === n.id) || !n.text.startsWith('Apertura enviada'),
    );
  for (const notice of state.notifications.filter((n) => !before.notifications.some((o) => o.id === n.id))) {
    const transfer = state.transfers.find(
      (t) => !before.transfers.some((old) => old.id === t.id) && t.status === 'in_transit',
    );
    if (transfer && notice.channel === 'transferencias') {
      notice.referenceId = transfer.id;
      notice.recipientId = transfer.recipientId;
    }
    if (!notice.type) {
      const types: Record<string, string> = {
        expense: 'gasto_pendiente',
        create_shipment: 'envio_creado',
        request_void: 'anulacion',
        report_damage: command.payload.loss ? 'reported_loss' : 'daño',
        submit_blind_count:
          command.payload.kind === 'closing'
            ? 'cierre'
            : state.shifts.find((s) => s.id === command.payload.shiftId)?.blindOpening?.status === 'matched'
              ? 'arqueo_solicitado'
              : 'apertura_diferencias',
        count: 'cierre',
        request_transfer: 'traslado',
        confirm_transfer: 'traslado_diferencias',
        pay: 'caja_tope',
      };
      notice.type = types[command.type] ?? notice.channel;
      notice.referenceId ??= (command.payload.shiftId ??
        command.payload.requestId ??
        command.payload.transferId ??
        command.payload.orderId) as string | undefined;
    }
  }
  if (
    command.type === 'v4' &&
    ['closing_proposal', 'closing_postreview', 'closing_resolve', 'reconcile'].includes(
      String(command.payload.action),
    )
  ) {
    const audit = state.audit.find((a) => a.eventId === command.id);
    if (audit) {
      const proposal = state.shifts.find((s) => s.id === command.payload.shiftId)?.v4Reviews?.at(-1);
      audit.detail = proposal?.turnCorrection
        ? `Corrección de turno · ${proposal.status === 'approved' ? 'Aprobada' : proposal.status === 'rejected' ? 'Rechazada' : 'Pendiente'}`
        : String(command.payload.action) + ' · ' + String(command.payload.notes ?? '');
      audit.change = {
        kind: 'v4',
        label: proposal ? 'Cierre · versión ' + proposal.version : 'Conciliación de merma',
        before: proposal
          ? { conteoEmpleado: state.counts.find((c) => c.id === proposal.employeeCountId) }
          : null,
        after: proposal
          ? {
              conteo: proposal.count,
              correcciones: proposal.corrections,
              estado: proposal.status,
              ...(proposal.turnCorrection && { resumen: proposal.turnCorrection }),
            }
          : null,
        proposedBy: {
          by: proposal?.by ?? actor.id,
          name: proposal?.proposedName ?? actor.name,
          at: proposal?.at ?? at,
        },
        votes: proposal?.reviewedBy
          ? [{ by: proposal.reviewedBy, name: actor.name, at: proposal.reviewedAt! }]
          : [],
      };
    }
  }
  processLiquidAlerts({ state, before, command, actor, at });
  for (const notice of state.notifications.filter(
    (n) =>
      n.referenceId &&
      (!n.resolved ||
        (command.type === 'v4' &&
          command.payload.action === 'closing_resolve' &&
          command.payload.shiftId === n.referenceId)),
  )) {
    const target = state.requests.find((r) => r.id === notice.referenceId);
    const shift = state.shifts.find((s) => s.id === notice.referenceId);
    const transfer = state.transfers.find((t) => t.id === notice.referenceId);
    if (
      (target &&
        (target.merma ? ['reconciled', 'lost'].includes(target.merma.state) : target.status !== 'pending')) ||
      (shift?.closingReview?.status === 'approved' && shift.v4Reviews?.at(-1)?.status !== 'pending') ||
      (shift &&
        command.type === 'v4' &&
        command.payload.action === 'closing_resolve' &&
        command.payload.shiftId === shift.id) ||
      transfer?.status === 'confirmed'
    )
      notice.resolved = {
        by:
          target?.liquidAlert || target?.reportedLoss
            ? 'Sistema'
            : target?.change?.expenseCorrection
              ? 'Administrador'
              : actor.name,
        at,
        eventId: command.id,
        ...(shift?.v4Reviews?.at(-1)?.status === 'rejected'
          ? { outcome: 'Propuesta rechazada · por corregir' }
          : {}),
      };
  }
}
export function activateScheduledCatalog(ctx: V4Context) {
  const queue = ctx.state.settings[0].v5?.scheduledCatalog;
  if (!queue?.some((item) => item.effectiveAt <= ctx.command.at)) return;
  const due = queue
    .filter((item) => item.effectiveAt <= ctx.command.at)
    .sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt) || a.id.localeCompare(b.id));
  ctx.state.settings[0].v5!.scheduledCatalog = queue.filter((item) => item.effectiveAt > ctx.command.at);
  for (const item of due) {
    const command = { ...ctx.command, id: item.id, type: 'v4' as const, payload: item.payload };
    applyV4({ ...ctx, command, at: item.effectiveAt, actor: { ...ctx.actor, id: item.by, role: 'admin' } });
    ctx.state.audit.push({
      id: eventId(command, 'activation'),
      eventId: item.id,
      action: 'catalog_effective',
      by: item.by,
      at: item.effectiveAt,
      deviceId: ctx.actor.deviceId,
      receivedAt: ctx.at,
      detail: 'Entró en vigencia el cambio de catálogo o receta aprobado.',
    });
  }
}
export function applyV4(ctx: V4Context): {
  referenceId?: string;
  message: string;
  purchaseDownloads?: import('./types.ts').Audit['purchaseDownloads'];
} {
  if (ctx.command.payload.action === 'purchase_download') return logSupplierDownload(ctx);
  if (ctx.command.payload.action === 'purchase_configure') return configurePurchases(ctx);
  if (ctx.command.payload.action === 'correct_expense') return applyExpenseCorrection(ctx);
  if (['request_opening_void', 'review_opening_void'].includes(String(ctx.command.payload.action)))
    return applyOpeningVoid(ctx);
  const { state, command, actor, at } = ctx;
  const p = command.payload as Record<string, any>;
  assert(actor.online, 'Esta operación requiere conexión.', 'ONLINE_REQUIRED');
  if (p.action === 'cancel_shift') return cancelShift(ctx);
  if (p.action === 'absent_closing') return startAbsentClosing(ctx);
  if (['recipe_matrix', 'inventory_configure'].includes(p.action) && p.effectiveOn) {
    assert(actor.role === 'admin', 'Esta operación requiere un administrador.', 'FORBIDDEN');
    assert(/^\d{4}-\d{2}-\d{2}$/.test(p.effectiveOn), 'Fecha de vigencia inválida.');
    const effectiveAt = new Date(p.effectiveOn + 'T00:00:00-05:00').toISOString();
    if (effectiveAt > at) {
      const payload = { ...p };
      delete payload.effectiveOn;
      applyV4({ ...ctx, state: structuredClone(state), command: { ...command, payload } });
      const queue = ((state.settings[0].v5 ??= {}).scheduledCatalog ??= []);
      assert(queue.length < 100, 'Hay demasiados cambios programados pendientes.');
      queue.push({ id: eventId(command, 'catalog-schedule'), effectiveAt, by: actor.id, payload });
      return { message: 'Cambio programado desde ' + p.effectiveOn + ' (Colombia).' };
    }
  }
  if (p.action === 'recipe_matrix') {
    assert(actor.role === 'admin', 'Esta operación requiere un administrador.', 'FORBIDDEN');
    assert(Array.isArray(p.rows) && p.rows.length > 0 && p.rows.length <= 100, 'Tabla de recetas inválida.');
    const keys = new Set<string>();
    for (const row of p.rows) {
      const key = row.sizeId ?? row.additionId;
      assert(typeof key === 'string' && !keys.has(key), 'Receta repetida.');
      keys.add(key);
      applyV4({
        ...ctx,
        command: {
          ...command,
          id: eventId(command, 'recipe-row:' + key),
          payload: { ...row, action: 'recipe' },
        },
      });
    }
    return { message: 'Tabla de recetas guardada.' };
  }
  if (p.action === 'open_candy') return openCandyPackage(ctx);
  if (p.action === 'sync_reregister') return replaySync(ctx);
  if (p.action === 'sync_check') {
    const ids = Array.isArray(p.requestIds) ? p.requestIds : [p.requestId];
    assert(ids.length <= 100, 'Selecciona hasta 100 operaciones.');
    let matched = 0;
    for (const request of state.requests.filter(
      (r) => r.type === 'sync' && r.status === 'pending' && ids.includes(r.id),
    )) {
      const source = request.originalCommand;
      assert(
        source && (actor.role === 'admin' || request.by === actor.id),
        'Solo puedes comprobar tus operaciones o actuar como administrador.',
        'FORBIDDEN',
      );
      const permission = commandPermission(source.type);
      assert(
        !permission || hasPermission(actor, permission),
        'No tienes permiso para comprobar esta operación.',
        'FORBIDDEN',
      );
      const orderId = syncOrderId(source);
      if (orderId && compareRecordedOrder(state, source, orderId).matches) {
        const requests = matchingSyncRequests(state, source, orderId);
        markSyncMatched(requests, orderId, actor, at);
        matched += requests.length;
      }
    }
    return {
      message: matched
        ? `${matched} operaciones conciliadas con el registro existente. Sin repetir movimientos.`
        : 'No hay coincidencia completa. Revisa las diferencias; no se modificó la venta.',
    };
  }
  if (
    [
      'global_count',
      'global_review',
      'inventory_configure',
      'presentation',
      'inventory_reference',
      'tank_capacity_correction',
      'register_article',
      'supply_catalog',
    ].includes(p.action)
  )
    return applyInventoryV5(ctx);
  if (p.action === 'start_closing') {
    const shift = state.shifts.find((s) => s.id === p.shiftId && s.status === 'open');
    assert(
      shift && isShiftCashier(actor, shift) && hasPermission(actor, 'shifts'),
      'Solo la caja del turno puede iniciar el cierre.',
      'FORBIDDEN',
    );
    shift.v4ClosingStarted = true;
    return { message: 'Ventas en pausa. Puedes registrar inventario, daños y gastos.' };
  }
  if (p.action === 'receive') {
    assert(hasPermission(actor, 'inventory'), 'Sin permiso para recibir mercancía.', 'FORBIDDEN');
    receive(ctx);
    return {
      message: 'Lo que llegó bien ya está en el inventario. Los dañados y lo que faltó los revisa un admin.',
    };
  }
  if (p.action === 'receive_before_closing') {
    assert(actor.role === 'admin', 'La recepción retroactiva requiere un administrador.', 'FORBIDDEN');
    const shift = state.shifts.find((item) => item.id === p.shiftId && item.status === 'closed');
    const count = state.counts.find((item) => item.id === shift?.closingCountId);
    const shipment = state.shipments.find((item) => item.id === p.shipmentId);
    assert(
      count && shipment && shipment.at <= (count.cutoffAt ?? count.at),
      'La compra debe ser anterior al conteo.',
    );
    const cutoff = count.cutoffAt ?? count.at;
    const cutoffTime = Date.parse(cutoff);
    const earliest = Date.parse(shipment.at);
    const selected = p.effectiveAt == null ? Math.max(earliest, cutoffTime - 1) : Date.parse(p.effectiveAt);
    assert(
      Number.isFinite(selected) && selected >= earliest && selected <= cutoffTime,
      'Elige una fecha y hora entre la compra y el conteo.',
    );
    const remaining = remainingShipmentQuantity(state, shipment, p.article);
    const current = purchaseAdjustedCount(state, count);
    assert(
      remaining > 0 && (current.differences?.[p.article] ?? 0) >= remaining,
      'El sobrante ya no coincide con el envío.',
    );
    receivePurchase(ctx, shipment.id, {
      effectiveAt: new Date(selected).toISOString(),
      lines: { [p.article]: { good: remaining, missing: 'later' } },
      undoAdjustment: p.undoAdjustment === true,
    });
    return { message: 'Recepción registrada antes del conteo. Se recalculó el cierre.' };
  }
  assert(actor.role === 'admin', 'Esta operación requiere un administrador.', 'FORBIDDEN');
  if (p.action === 'resolve_supply_surplus') return resolveSupplySurplus(ctx);
  if (['candy', 'recipe'].includes(p.action) && p.effectiveOn) {
    assert(/^\d{4}-\d{2}-\d{2}$/.test(p.effectiveOn), 'Fecha de vigencia inválida.');
    const effectiveAt = new Date(p.effectiveOn + 'T00:00:00-05:00').toISOString();
    if (effectiveAt > at) {
      const payload = { ...p };
      delete payload.effectiveOn;
      applyV4({ ...ctx, state: structuredClone(state), command: { ...command, payload } });
      const queue = ((state.settings[0].v5 ??= {}).scheduledCatalog ??= []);
      assert(queue.length < 100, 'Hay demasiados cambios programados pendientes.');
      queue.push({ id: eventId(command, 'catalog-schedule'), effectiveAt, by: actor.id, payload });
      return { message: 'Cambio programado desde ' + p.effectiveOn + ' (Colombia).' };
    }
  }
  const config = (state.settings[0].v4 ??= {});
  switch (p.action) {
    case 'configure': {
      for (const key of ['lowStockDays', 'lossDays', 'candyTolerance'] as const)
        if (p[key] !== undefined)
          config[key] = quantity(p[key], key, key === 'candyTolerance' ? 1 : 365, key === 'candyTolerance');
      if (p.telegram) {
        assert(Array.isArray(p.telegram.groups) && p.telegram.groups.length <= 20, 'Grupos inválidos.');
        assert(
          p.telegram.groups.every(
            (g: any) =>
              typeof g.id === 'string' &&
              typeof g.name === 'string' &&
              g.name.length <= 100 &&
              /^-?\d+$/.test(g.chatId),
          ),
          'Nombre o identificador de grupo inválido.',
        );
        assert(/^([01]\d|2[0-3]):[0-5]\d$/.test(p.telegram.dailyTime), 'Hora inválida.');
        assert(
          p.telegram.rules &&
            Object.values(p.telegram.rules).every(
              (r: any) =>
                typeof r.enabled === 'boolean' && p.telegram.groups.some((g: any) => g.id === r.groupId),
            ),
          'Destino de aviso inválido.',
        );
        assert(
          p.telegram.enabled === undefined || typeof p.telegram.enabled === 'boolean',
          'Interruptor inválido.',
        );
        const mentions = p.telegram.mentions === undefined ? config.telegram?.mentions : p.telegram.mentions;
        assert(
          mentions === undefined ||
            (mentions &&
              typeof mentions === 'object' &&
              !Array.isArray(mentions) &&
              Object.entries(mentions).every(
                ([key, value]) =>
                  /^[a-f0-9-]{36}$/i.test(key) &&
                  typeof value === 'string' &&
                  /^@?[a-z0-9_]{1,64}$/i.test(value),
              )),
          'Usuarios de Telegram inválidos.',
        );
        config.telegram = {
          enabled: p.telegram.enabled !== false,
          mentions: mentions
            ? Object.fromEntries(
                Object.entries(mentions).map(([key, value]) => [key, String(value).replace(/^@/, '')]),
              )
            : undefined,
          dailyTime: p.telegram.dailyTime,
          summaryFollowsCutoff:
            p.telegram.summaryFollowsCutoff ??
            config.telegram?.summaryFollowsCutoff ??
            p.telegram.dailyTime === '22:00',
          groups: p.telegram.groups.map((g: any) => ({ id: g.id, name: g.name, chatId: g.chatId })),
          rules: Object.fromEntries(
            Object.entries(p.telegram.rules).map(([key, r]) => [
              key,
              { enabled: (r as any).enabled, groupId: (r as any).groupId },
            ]),
          ),
        };
      }
      break;
    }
    case 'candy': {
      const id = String(p.id || 'supply:' + eventId(command, 'candy'));
      assert(id.startsWith('supply:'), 'Identificador inválido.');
      const list = structuredClone(candies(state));
      const candy = {
        id,
        name: v4Note(p.name),
        active: p.active !== false,
        unit: p.unit,
        perBag: quantity(p.perBag, 'Contenido por bolsa', 1000000),
        cost: money(p.cost, 'Costo de bolsa', true),
      };
      assert(['unidades', 'oz', 'g'].includes(candy.unit), 'Unidad inválida.');
      const index = list.findIndex((c) => c.id === id);
      // El dulce puede llamarse como sus presentaciones, no como otro artículo.
      assertRenamedArticleName(state, candy.name, list[index]?.name, [
        id,
        ...presentations(state)
          .filter((item) => item.candyId === id)
          .map((item) => item.id),
      ]);
      if (index < 0) list.push(candy);
      else list[index] = candy;
      config.candies = list;
      break;
    }
    case 'recipe': {
      const priorRecipe = structuredClone(
        p.sizeId ? candyRecipe(state, p.sizeId) : additionRecipe(state, p.additionId),
      );
      const entries = Object.entries(p.recipe ?? {}) as [string, unknown][];
      assert(
        entries.every(
          ([id, n]) =>
            candies(state).some((c) => c.id === id) && typeof n === 'number' && Number.isFinite(n) && n >= 0,
        ),
        'Receta inválida.',
      );
      if (p.sizeId) {
        assert(
          state.sizes.some((s) => s.id === p.sizeId),
          'Tamaño desconocido.',
        );
        (config.recipes ??= {})[p.sizeId] = Object.fromEntries(entries) as Record<string, number>;
      } else {
        assert(
          ['cintas', 'bonbon', 'chicles', 'gomitas', 'todos'].includes(p.additionId),
          'Adición desconocida.',
        );
        (config.additionRecipes ??= {})[p.additionId] = Object.fromEntries(entries) as Record<string, number>;
      }
      state.parameters.push({
        id: eventId(command, 'recipe-version'),
        by: actor.id,
        at,
        kind: 'recipe',
        version: state.parameters.filter((r) => r.kind === 'recipe').length + 1,
        before: priorRecipe,
        after: { sizeId: p.sizeId, additionId: p.additionId, recipe: Object.fromEntries(entries) },
      });
      break;
    }
    case 'categories': {
      assert(
        Array.isArray(p.categories) && p.categories.length > 0 && p.categories.length <= 100,
        'Categorías inválidas.',
      );
      assert(
        p.categories.every(
          (c: any) =>
            typeof c.name === 'string' &&
            c.name.trim() &&
            typeof c.group === 'string' &&
            c.group.trim() &&
            ['Costo', 'Gasto', 'Inversión'].includes(c.nature) &&
            ['Fijo', 'Variable'].includes(c.behavior),
        ),
        'Clasificación inválida.',
      );
      const nextCategories = structuredClone(p.categories);
      for (const old of expenseCategories(state)) {
        if (
          state.expenses.some(
            (expense) =>
              expense.category === old.name ||
              expense.classification?.name === old.name ||
              expense.splits?.some((part) => part.classification.name === old.name),
          ) &&
          !p.categories.some((c: any) => c.name === old.name)
        )
          nextCategories.push({ ...old, active: false });
      }
      config.expenseCategories = nextCategories;
      state.settings[0].expenseCategories = nextCategories
        .filter((c: any) => !c.adminOnly && c.active !== false && c.group !== 'Mercancía e insumos')
        .map((c: any) => c.name);
      break;
    }
    case 'migrate_expenses': {
      assert(!config.expensesMigratedAt, 'La reclasificación ya fue aplicada.');
      for (const expense of state.expenses) {
        const match = expenseCategories(state).find(
          (c) => c.name === (p.overrides?.[expense.id] ?? expense.category),
        );
        expense.classification = match ?? {
          name: expense.category,
          group:
            expense.category === 'Insumos'
              ? 'Mercancía e insumos'
              : expense.category === 'Transporte'
                ? 'Logística'
                : 'Operación',
          nature: expense.category === 'Insumos' || expense.category === 'Transporte' ? 'Costo' : 'Gasto',
          behavior: 'Variable',
        };
      }
      config.expensesMigratedAt = at;
      break;
    }
    case 'reclassify_expense': {
      const expense = state.expenses.find((e) => e.id === p.expenseId && e.status !== 'voided');
      assert(expense, 'Gasto desconocido.');
      assert(!expense.payroll, 'Corrige este pago desde Nómina.');
      assert(
        typeof p.category !== 'string' || !isPayrollCategory(p.category) || expense.category === p.category,
        'Los pagos de personal se registran en Nómina.',
      );
      assert(!expense.splits?.length, 'Cambia las categorías desde el desglose.');
      if (p.expectedAmount !== undefined)
        assert(expense.amount === p.expectedAmount, 'El importe del gasto cambió. Revisa el registro.');
      const category = expenseCategories(state).find((c) => c.name === p.category && c.active !== false);
      assert(
        category && category.group !== 'Mercancía e insumos',
        'Categoría no disponible para un gasto suelto.',
      );
      v4Note(p.notes);
      expense.category = category.name;
      expense.classification = structuredClone(category);
      if (!canLinkLogistics({ classification: category })) delete expense.shipmentIds;
      expense.correctionVersion = (expense.correctionVersion ?? 0) + 1;
      if (p.shipmentIds !== undefined) {
        assert(
          Array.isArray(p.shipmentIds) &&
            p.shipmentIds.every((id: string) => state.shipments.some((s) => s.id === id)),
          'Compras o envíos desconocidos.',
        );
        assert(
          !p.shipmentIds.length || canLinkLogistics({ classification: category }),
          'Solo se vinculan flete, transporte o comisión.',
        );
        expense.shipmentIds = [...new Set<string>(p.shipmentIds)];
      }
      break;
    }
    case 'link_logistics': {
      const expense = state.expenses.find(
        (e) => e.id === p.expenseId && ['approved', 'pending'].includes(e.status),
      );
      assert(expense && !expense.splits?.length, 'Selecciona un gasto sin desglose.');
      assert(
        canLinkLogistics(expenseParts(state, expense)[0]),
        'Solo se vinculan flete, transporte o comisión.',
      );
      v4Note(p.notes);
      assert(
        Array.isArray(p.shipmentIds) &&
          p.shipmentIds.length <= 100 &&
          p.shipmentIds.every((id: string) =>
            state.shipments.some((s) => s.id === id && s.status !== 'voided'),
          ),
        'Envíos desconocidos.',
      );
      expense.shipmentIds = [...new Set<string>(p.shipmentIds)];
      expense.correctionVersion = (expense.correctionVersion ?? 0) + 1;
      break;
    }
    case 'review_receipt':
      reviewReceipt(ctx);
      break;
    case 'reconcile':
      reconcile(ctx);
      break;
    case 'resolve_liquid_alert':
      resolveLiquidAlert({
        state,
        actor,
        at,
        requestId: String(p.requestId),
        notes: v4Note(p.notes),
      });
      break;
    case 'liquid_alert_reading':
      return resolveLiquidAlertWithReading(ctx);
    case 'closing_postreview':
      return postClosingReview(ctx);
    case 'closing_proposal':
      return closingProposal(ctx) ?? { message: 'Cambio guardado.' };
    case 'closing_resolve':
      return resolveClosing(ctx) ?? { message: 'Cambio guardado.' };
    case 'candy_count':
      candyCount(ctx);
      break;
    case 'test_notice':
      v4Notify(ctx, 'prueba', 'Mensaje de prueba de Dexter’s');
      break;
    default:
      throw new Error('Acción desconocida.');
  }
  return { message: 'Cambio guardado.' };
}
export function remainingShipmentQuantity(
  state: State,
  shipment: State['shipments'][number],
  article: string,
) {
  if (shipment.pendingAfterCorrection) return shipment.pendingAfterCorrection[article] ?? 0;
  const prior = state.receipts
    .filter((row) => row.shipmentId === shipment.id)
    .reduce(
      (sum, row) =>
        sum +
        (row.items[article] ?? 0) +
        (row.missing?.[article] === 'lost'
          ? Math.max(0, (row.expected?.[article] ?? 0) - (row.items[article] ?? 0))
          : 0),
      0,
    );
  return Math.max(0, (shipment.items.find((line) => line.article === article)?.quantity ?? 0) - prior);
}

export function merchandiseArrivals(state: State, actor: Actor) {
  if (state.merchandiseArrivals) return state.merchandiseArrivals;
  const active = state.shifts.find((item) => item.status === 'open');
  const prior = state.shifts
    .filter((item) => item.closedAt && item.id !== active?.id)
    .map((item) => item.closedAt!)
    .sort()
    .at(-1);
  return state.receipts.flatMap((receipt) => {
    const at = receipt.recordedAt ?? receipt.at;
    if (
      (prior && at <= prior) ||
      receipt.deviceId === actor.deviceId ||
      state.shipments.some((item) => item.id === receipt.shipmentId && item.status === 'voided')
    )
      return [];
    const items = Object.fromEntries(
      Object.entries(receipt.items).flatMap(([article, total]) => {
        const good = total - (receipt.damaged[article] ?? 0);
        return good > 0 ? [[article, good]] : [];
      }),
    );
    return Object.keys(items).length ? [{ id: receipt.id, at, items }] : [];
  });
}

function receive(ctx: V4Context) {
  receivePurchase(ctx, ctx.command.payload.shipmentId, {
    lines: ctx.command.payload.lines as Parameters<typeof receivePurchase>[2]['lines'],
    undoAdjustment: ctx.command.payload.undoAdjustment === true,
  });
}

export function receivePurchase(
  ctx: V4Context,
  shipmentId: unknown,
  options: {
    effectiveAt?: string;
    immediate?: boolean;
    undoAdjustment?: boolean;
    lines?: Record<
      string,
      { good?: number; damaged?: number; missing?: 'later' | 'lost'; photos?: string[] }
    >;
  },
) {
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  const shipment = state.shipments.find(
    (s) => s.id === shipmentId && (s.status === 'in_transit' || s.status === 'partial'),
  );
  assert(shipment, 'Envío pendiente no disponible.');
  const items: Record<string, number> = {},
    damaged: Record<string, number> = {},
    expected: Record<string, number> = {},
    photos: Record<string, string[]> = {};
  const missing: Record<string, 'later' | 'lost'> = {};
  for (const line of shipment.items) {
    const remaining = remainingShipmentQuantity(state, shipment, line.article),
      input = options.immediate
        ? { good: remaining }
        : (options.lines?.[line.article] ?? { missing: 'later' });
    const good = quantity(input.good ?? 0, 'Llegaron bien', remaining, true),
      bad = quantity(input.damaged ?? 0, 'Dañados', remaining - good, true);
    assert(
      line.article.startsWith('liquid:') || (Number.isInteger(good) && Number.isInteger(bad)),
      'Las unidades y bolsas recibidas deben ser enteras.',
    );
    expected[line.article] = remaining;
    items[line.article] = good + bad;
    damaged[line.article] = bad;
    photos[line.article] = Array.isArray(input.photos) ? input.photos : [];
    assert(!bad || photos[line.article].length > 0, 'Adjunta al menos una foto por artículo dañado.');
    assert(
      photos[line.article].every((id) =>
        state.attachments.some(
          (a) => a.id === id && a.status === 'uploaded' && (a.by === actor.id || actor.role === 'admin'),
        ),
      ),
      'Foto no disponible.',
    );
    if (good + bad < remaining) {
      assert(input.missing === 'later' || input.missing === 'lost', 'Indica si lo faltante viene después.');
      missing[line.article] = input.missing;
      if (input.missing === 'lost') v4Note(p.notes);
    }
  }
  assert(
    Object.values(items).some((n) => n > 0) || Object.values(missing).includes('lost'),
    'Registra una recepción o faltante definitivo.',
  );
  const id = eventId(command, 'receipt');
  state.receipts.push({
    id,
    shipmentId: shipment.id,
    by: actor.id,
    at: options.effectiveAt ?? at,
    recordedAt: at,
    deviceId: actor.deviceId,
    ...(options.immediate && { immediate: true }),
    items,
    damaged,
    expected,
    photos,
    missing,
    v4: true,
    evidenceId: Object.values(photos).flat()[0] ?? '',
    notes: String(p.notes ?? ''),
  });
  const movements = Object.entries(items).map(([article, total]) => ({
    article,
    quantity: (total - damaged[article]) * (candies(state).find((c) => c.id === article)?.perBag ?? 1),
    at: options.effectiveAt ?? at,
  }));
  if (options.undoAdjustment)
    compensatePurchaseStock(
      ctx,
      movements.map((row) => ({ ...row, at: options.effectiveAt ?? shipment.at })),
      id,
      options.effectiveAt ? undefined : at,
    );
  for (const movement of movements) {
    const previous = state.stock.length;
    v4Move({ ...ctx, at: movement.at }, movement.article, movement.quantity, 'receipt', id);
    if (state.stock.length > previous) state.stock.at(-1)!.recordedAt = at;
  }
  shipment.status = Object.entries(expected).every(
    ([article, n]) => items[article] >= n || missing[article] === 'lost',
  )
    ? 'received'
    : 'partial';
  if (shipment.pendingAfterCorrection)
    shipment.pendingAfterCorrection = Object.fromEntries(
      Object.entries(expected).flatMap(([article, quantity]) => {
        const remaining = quantity - items[article];
        return remaining > 1e-7 && missing[article] !== 'lost' ? [[article, remaining]] : [];
      }),
    );
  const receipt = state.receipts.at(-1)!;
  const hasIssues = receiptIssues(receipt).length > 0;
  if (!hasIssues) receipt.autoReviewed = { at, notes: cleanReceiptReview };
  if (hasIssues || !options.immediate)
    v4Notify(
      ctx,
      hasIssues ? 'recepcion_diferencias' : 'recepcion_completa',
      hasIssues ? 'Mercancía recibida con novedades' : 'Mercancía recibida completa',
      id,
    );
}
function reviewReceipt(ctx: V4Context) {
  const { state, actor, at } = ctx,
    p = ctx.command.payload as Record<string, any>;
  const receipt = state.receipts.find(
    (r) =>
      r.id === p.receiptId &&
      r.v4 &&
      state.shipments.some((s) => s.id === r.shipmentId && s.status !== 'voided'),
  );
  assert(receipt, 'Recepción no disponible.');
  assert(receipt.by !== actor.id, 'Otro administrador debe revisar tu recepción.', 'FORBIDDEN');
  const article = String(p.article),
    bad = receipt.damaged[article] ?? 0;
  assert(receiptIssues(receipt).includes(article), 'El artículo no tiene una novedad para revisar.');
  assert(!receiptLineReview(state, receipt, article), 'Esta línea ya se revisó.');
  const good = quantity(p.good ?? 0, 'Dañados corregidos a buenos', bad, true),
    notes = v4Note(p.notes);
  const factor = candies(state).find((c) => c.id === article)?.perBag ?? 1;
  if (good) {
    v4Move({ ...ctx, at: receipt.at }, article, good * factor, 'receipt_correction', receipt.id);
    state.stock.at(-1)!.recordedAt = at;
  }
  const shipment = state.shipments.find((s) => s.id === receipt.shipmentId)!;
  const lost =
    receipt.missing?.[article] === 'lost'
      ? Math.max(0, (receipt.expected?.[article] ?? 0) - (receipt.items[article] ?? 0))
      : 0;
  if (bad - good + lost > 0)
    addMerma(ctx, {
      type: 'Transporte',
      article,
      quantity: (bad - good + lost) * factor,
      unitCost: (shipment.items.find((i) => i.article === article)?.unitCost ?? 0) / factor,
      saleValue: 0,
      receiptId: receipt.id,
      sourceId: receipt.id,
    });
  if (receiptIssues(receipt).every((id) => id === article || receiptLineReview(state, receipt, id))) {
    for (const n of state.notifications.filter((n) => n.referenceId === receipt.id))
      n.resolved = { by: actor.id, at };
    v4Notify(ctx, 'recepcion_resuelta', 'Recepción revisada', receipt.id);
  }
}
function reconcile(ctx: V4Context) {
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  const request = state.requests.find((r) => r.id === p.mermaId && r.merma && !r.merma.superseded);
  assert(request?.merma, 'Merma no disponible.');
  assert(currentMerma(state, request), 'Esta merma pertenece al historial anterior al reinicio.');
  const m = request.merma,
    notes = v4Note(p.kind === 'discard_surplus' && !p.notes ? 'No es la misma pérdida' : p.notes);
  if (p.kind === 'discard_surplus' || p.kind === 'undo_correction') {
    const choice = surplusChoices(state, request).find((option) => option.count.id === p.surplusCountId);
    assert(choice, 'El sobrante ya no está disponible.');
    if (p.kind === 'undo_correction') {
      assert(
        choice.adjustment?.id === p.adjustmentId && choice.adjustment,
        'La corrección de inventario ya no está disponible.',
      );
      v4Move(
        ctx,
        m.article,
        -choice.adjustment.quantity,
        'inventory_correction_undone',
        choice.adjustment.id,
      );
      if (countAlreadyAdjusted(state, choice.count, m.article))
        v4Move(
          ctx,
          m.article,
          choice.adjustment.quantity,
          'inventory_correction_counted',
          choice.adjustment.id,
        );
    }
    (m.discardedSurpluses ??= []).push({ countId: choice.count.id, by: actor.id, at });
    m.history.push({
      by: actor.id,
      at,
      notes: `${p.kind === 'undo_correction' ? 'Corrección de inventario deshecha' : 'Sobrante descartado'} · ${notes}`,
    });
    return;
  } else if (p.kind === 'loss' || p.kind === 'reopen') {
    const recovered = m.recoveries.reduce((sum, item) => sum + item.quantity, 0);
    m.state =
      p.kind === 'loss' ? 'lost' : recovered >= m.quantity ? 'reconciled' : recovered ? 'partial' : 'open';
    m.history.push({ by: actor.id, at, notes });
  } else if (p.kind === 'served') {
    assert(
      canReclassifyServedLoss(m),
      'Selecciona un vaso de conteo con solo el costo del envase y sin valor de venta.',
    );
    const shift = state.shifts.find((item) => item.id === m.shiftId);
    const count =
      state.counts.find((item) => item.id === shift?.closingCountId) ??
      state.counts.find((item) => item.id === m.sourceId);
    assert(count, 'El conteo original de la pérdida no está disponible.');
    const cutoff = count.cutoffAt ?? shift?.closedAt ?? mermaDate(state, request);
    const served = servedCupLoss(state, count, m.article, m.quantity, cutoff);
    assert(served?.saleValue, 'El tamaño no tiene un precio de venta disponible.');
    const returned = m.recoveries
      .filter((item) => item.kind === 'product')
      .reduce((sum, item) => sum + item.quantity, 0);
    const already = m.emptyCup ? {} : (m.deductedComponents ?? {});
    const deductions = Object.fromEntries(
      Object.entries(unmeasuredServedComponents(state, count, served.components, cutoff)).filter(
        ([article]) => !already[article],
      ),
    );
    for (const [article, amount] of Object.entries(deductions))
      v4Move(ctx, article, -amount * Math.max(0, 1 - returned / m.quantity), 'merma_served', request.id);
    m.components = served.components;
    m.deductedComponents = { ...already, ...deductions };
    m.emptyCup = false;
    m.unitCost = served.unitCost;
    m.saleValue = served.saleValue;
    m.costMissing = served.costMissing;
    m.costBreakdown = served.costBreakdown;
    m.saleBasis = served.saleBasis;
    for (const recovery of m.recoveries)
      if (recovery.kind === 'product' || recovery.kind === 'surplus')
        recovery.amount = recovery.quantity * m.unitCost;
    m.history.push({ by: actor.id, at, notes: 'Pérdida corregida a vaso servido · ' + notes });
  } else if (p.kind === 'empty') {
    assert(
      m.article.startsWith('cup:') && !m.emptyCup && Object.keys(m.components ?? {}).length > 0,
      'Selecciona una merma de vaso servido.',
    );
    const recovered = m.recoveries.filter((r) => r.kind === 'product').reduce((n, r) => n + r.quantity, 0);
    for (const [id, q] of Object.entries(m.deductedComponents ?? m.components ?? {}))
      v4Move(ctx, id, q * (1 - recovered / m.quantity), 'merma_empty', request.id);
    m.emptyCup = true;
    const cupCost =
      m.costBreakdown?.[m.article]?.unitCost ?? componentCost(state, m.article, mermaDate(state, request));
    m.unitCost = cupCost ?? 0;
    m.saleValue = 0;
    m.costMissing = m.costBreakdown?.[m.article]?.source === 'missing' || cupCost === null;
    if (m.costBreakdown?.[m.article]) m.costBreakdown = { [m.article]: m.costBreakdown[m.article] };
    m.saleBasis = 'Vaso vacío · solo costo del envase';
    m.state = 'lost';
    for (const recovery of m.recoveries)
      if (recovery.kind === 'product' || recovery.kind === 'surplus')
        recovery.amount = recovery.quantity * m.unitCost;
    m.history.push({ by: actor.id, at, notes: 'Vaso vacío · cerrada como pérdida · ' + notes });
  } else {
    assert(m.state === 'open' || m.state === 'partial', 'Reabre la merma antes de conciliar.');
    const recovered = m.recoveries.reduce((n, r) => n + r.quantity, 0);
    const qty = quantity(
      m.article === 'cash' && p.kind === 'money' ? p.amount : p.quantity,
      'Cantidad recuperada',
      Math.max(0, m.quantity - recovered),
    );
    const amount = p.kind === 'money' ? money(p.amount, 'Dinero recibido') : qty * m.unitCost;
    if (p.kind === 'product') {
      assert(m.article !== 'cash', 'El efectivo se recupera como dinero.');
      if (p.surplusCountId) {
        const available = surplusChoices(state, request).find(
          (option) => option.count.id === p.surplusCountId,
        )?.remaining;
        const opening = ctx.openingSurplus;
        assert(
          (available ?? 0) >= qty ||
            (opening &&
              opening.id === p.surplusCountId &&
              opening.article === m.article &&
              opening.quantity >= qty),
          'El sobrante disponible no cubre la recuperación.',
        );
      } else v4Move(ctx, m.article, qty, 'merma_recovery', request.id);
      if (!m.emptyCup && !p.surplusCountId)
        for (const [id, q] of Object.entries(m.deductedComponents ?? m.components ?? {}))
          v4Move(ctx, id, (q * qty) / m.quantity, 'merma_components_returned', request.id);
    } else {
      assert(p.kind === 'money', 'Acción de conciliación inválida.');
      const active = state.shifts.find((s) => s.status === 'open'),
        cash = p.destination === 'cash';
      assert(
        cash ? !!active : state.locations.some((l) => l.id === p.destination && l.active),
        'Selecciona una cuenta activa.',
      );
      if (m.orderId) {
        const order = state.orders.find((o) => o.id === m.orderId);
        assert(
          order &&
            order.status === 'unpaid_incident' &&
            amount <=
              order.total -
                state.payments.filter((x) => x.orderId === order.id).reduce((n, x) => n + x.amount, 0),
          'El pago supera el saldo del pedido.',
        );
        state.payments.push({
          id: eventId(command, 'recovery-payment'),
          orderId: order.id,
          shiftId: cash ? active!.id : order.shiftId,
          cashierId: actor.id,
          amount,
          type: 'cash',
          method: cash ? 'cash' : 'transfer',
          accountId: cash ? undefined : p.destination,
          at,
          eventId: command.id,
        });
        if (
          state.payments.filter((x) => x.orderId === order.id).reduce((n, x) => n + x.amount, 0) >=
          order.total
        ) {
          order.status = 'paid';
          order.paidAt = at;
          order.cashierId = actor.id;
          order.version++;
        }
      } else
        state.transfers.push({
          id: eventId(command, 'recovery'),
          by: actor.id,
          recipientId: cash
            ? active!.cashierId
            : state.locations.find((l) => l.id === p.destination)!.custodianId,
          from: 'merma:' + request.id,
          to: cash ? 'cash:' + active!.id : p.destination,
          amount,
          status: 'confirmed',
          at,
          executedAt: at,
          confirmedAt: at,
          confirmedBy: actor.id,
          receivedAmount: amount,
          notes: 'Recuperación de merma · ' + notes,
          type: 'transfer',
          votes: [],
        });
    }
    m.recoveries.push({
      id: eventId(command, 'reconciliation'),
      by: actor.id,
      at,
      kind: p.kind === 'product' && p.surplusCountId ? 'surplus' : p.kind,
      quantity: qty,
      amount,
      notes,
      from: p.surplusCountId ?? v4Note(p.from),
    });
    m.state = recovered + qty >= m.quantity ? 'reconciled' : 'partial';
  }
  v4Notify(ctx, 'merma_conciliada', 'Pérdida conciliada', request.id);
}
function candyCount(ctx: V4Context) {
  assert(
    !ctx.state.settings[0].v5?.activatedAt,
    'Los dulces se cuentan en paquetes cerrados desde el arqueo de referencia.',
  );
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  const candy = candies(state).find((c) => c.id === p.article);
  assert(candy, 'Dulce desconocido.');
  const bags = quantity(p.bags ?? 0, 'Bolsas cerradas', 1000000, true);
  assert(Number.isInteger(bags), 'Indica bolsas enteras.');
  const fraction = p.fraction === undefined ? undefined : quantity(p.fraction, 'Fracción', 1, true);
  const units =
    fraction !== undefined
      ? fraction * candy.perBag
      : quantity(p.units ?? 0, 'Unidades abiertas', candy.perBag, true);
  const counted = bags * candy.perBag + units,
    expected = stockBalances(state)[candy.id] ?? 0;
  const old = state.counts.filter((c) => Object.hasOwn(c.items, candy.id)).at(-1);
  const entries = state.stock.filter((m) => m.article === candy.id && (!old || m.at > old.at));
  const consumption = -entries
    .filter((m) => m.reason === 'candy_sale' || m.reason === 'merma_served')
    .reduce((n, m) => n + m.quantity, 0);
  const excess = expected - counted,
    tolerance = state.settings[0].v4?.candyTolerance ?? 0.1;
  const id = eventId(command, 'candy-count');
  state.counts.push({
    id,
    kind: 'audit',
    by: actor.id,
    at,
    items: { [candy.id]: counted },
    expectedItems: { [candy.id]: expected },
    differences: { [candy.id]: -excess },
    notes: String(p.notes ?? ''),
  });
  v4Move(ctx, candy.id, -excess, 'candy_count', id);
  if (excess > Math.max(0, consumption * tolerance)) {
    addMerma(ctx, {
      type: 'Dulces',
      article: candy.id,
      quantity: excess,
      unitCost: componentCost(state, candy.id, at) ?? 0,
      saleValue: 0,
      sourceId: id,
    });
    v4Notify(ctx, 'daño', 'Lo que no cuadra · ' + candy.name, id);
  }
}

function replaySync(ctx: V4Context) {
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  const request = state.requests.find((r) => r.id === p.requestId && r.type === 'sync');
  assert(request?.originalCommand, 'Operación en conflicto no disponible.');
  assert(
    actor.role === 'admin' ||
      ((actor.online || actor.primary) &&
        request.by === actor.id &&
        request.originalCommand.actorId === actor.id &&
        state.shifts.some(
          (s) => s.id === request.originalCommand!.shiftId && s.status === 'open' && s.cashierId === actor.id,
        )),
    'Solo el responsable del turno original o un administrador puede volver a registrar esta operación.',
    'FORBIDDEN',
  );
  if (request.status === 'approved' && ['reregister', 'matched'].includes(request.resolutionAction ?? ''))
    return { referenceId: request.id, message: 'La operación ya se volvió a registrar.' };
  assert(request.status === 'pending', 'El conflicto ya fue resuelto.');
  assert(p.verified === true, 'Confirma el pedido, el dinero y la entrega antes de repetir el registro.');
  const notes = v4Note(p.notes),
    source = request.originalCommand;
  const permission = commandPermission(source.type);
  assert(
    !permission || hasPermission(actor, permission),
    'No tienes permiso para volver a registrar esta operación.',
    'FORBIDDEN',
  );
  assert(
    ['create_order', 'update_order', 'pay', 'deliver', 'cancel_order', 'send_order'].includes(source.type),
    'Esta operación se concilia desde su revisión específica.',
  );
  const orderId = syncOrderId(source),
    order = state.orders.find((o) => o.id === orderId);
  if (orderId && compareRecordedOrder(state, source, orderId).matches) {
    markSyncMatched(matchingSyncRequests(state, source, orderId), orderId, actor, at);
    return {
      referenceId: request.id,
      message: 'El registro ya coincide. Conflicto resuelto sin repetir movimientos.',
    };
  }
  if (source.type === 'pay' && order?.status === 'paid')
    assert(false, compareRecordedOrder(state, source, orderId).reason);
  if (source.type === 'deliver') {
    const intent = source.payload.syncIntent as { deliveryBefore?: Record<string, number> } | undefined;
    assert(
      intent?.deliveryBefore &&
        order?.lines.every((line) => line.delivered === intent.deliveryBefore![line.id]),
      'La entrega cambió o el intento antiguo no conserva sus cantidades originales. Revisa lo entregado antes de registrar una nueva entrega.',
    );
  }
  const shift = state.shifts.find((s) => s.id === (order?.shiftId ?? source.shiftId) && s.status === 'open');
  assert(shift, 'El turno original ya cerró. Registra el hallazgo en la revisión posterior de ese turno.');
  let resolutionId = order?.id;
  if (source.type === 'create_order' && order)
    assert(false, compareRecordedOrder(state, source, orderId).reason);
  {
    if (source.type === 'pay' && typeof source.payload.expectedTotal === 'number')
      assert(
        order?.total === source.payload.expectedTotal,
        'El importe cambió. Verifica la venta en la revisión de caja.',
      );
    const surrogate = {
      ...actor,
      id: source.actorId,
      role: 'encargado' as const,
      deviceId: source.deviceId,
      primary: shift.deviceId === source.deviceId,
      permissions: undefined,
    };
    const payload = {
      ...source.payload,
      expectedVersion: order?.version,
      offline: false,
      syncAfterConflict: undefined,
      ...(source.type === 'create_order' ? { orderId } : {}),
      offlinePermit: undefined,
    };
    const replay = {
      ...source,
      id: eventId(command, 'sync-replay:' + request.id),
      branchId: command.branchId,
      at: source.at,
      configVersion: state.settings[0].version,
      payload,
    };
    const applied = applyCommand(state, replay, surrogate, at);
    assert(applied.result.status === 'accepted', 'La operación requiere revisión antes de repetirse.');
    Object.assign(state, applied.state);
    const audit = state.audit.find((a) => a.eventId === replay.id);
    if (audit) {
      audit.by = actor.id;
      audit.detail = 'Operación vuelta a registrar por ' + actor.name + ' · ' + notes;
    }
    resolutionId = applied.result.referenceId ?? orderId;
  }
  const resolved = state.requests.find((r) => r.id === request.id)!;
  resolved.status = 'approved';
  resolved.reviewedBy = actor.id;
  resolved.reviewedAt = at;
  resolved.resolutionAction = 'reregister';
  resolved.resolutionId = resolutionId;
  resolved.resolutionNotes = notes;
  v4Notify(ctx, 'sincronizacion', 'Conflicto resuelto: operación vuelta a registrar.', request.id);
  return { referenceId: request.id, message: 'Operación registrada y conflicto resuelto.' };
}
