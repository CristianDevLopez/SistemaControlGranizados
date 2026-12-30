import { shiftBusinessDate, shiftExpiresAt } from './operating-day.ts';
import { ownPayrollSchedule } from './payroll.ts';
import { expensePaid } from './expense-payment.ts';
import {
  cashExpected,
  closingPaymentMethods,
  paymentsByMethod,
  pendingCashExpenses,
  cupBalances,
  usesCupPackages,
} from './engine.ts';
import { shiftSales } from './turn-review.ts';
import { todayData } from './today.ts';
import { merchandiseArrivals } from './v4-runtime.ts';
import { isPendingProfitAttempt, isProfitLine } from './profit-distributions.ts';

import { initialState } from './initial.ts';
import { openingBlock } from './opening-void.ts';
import { withdrawBlock } from './withdraw-request.ts';
import {
  archivedRequest,
  archivedShiftReview,
  hasPosteriorClosingReview,
  settledShift,
} from './closing-archive.ts';
import { isSale, orderPaymentLabels, paymentMethod, paymentTotals, salePayments } from './payment-methods.ts';
import { hasPermission, isOrderAssistant, shiftBlocksSales } from './access.ts';
import type { Actor, Order, Promotion, Shift, State } from './types.ts';

export function operatingShift(state: State): Shift | undefined {
  const own = state.shifts.find((shift) => shift.status === 'open');
  if (own || !state.sharedShift) return own;
  return {
    id: state.sharedShift.id,
    status: 'open',
    cashierId: '',
    deviceId: '',
    requestedAt: '',
    businessDate: state.sharedShift.businessDate,
    operationalExpiresAt: state.sharedShift.operationalExpiresAt,
    operationalCutoffMinutes: state.sharedShift.operationalCutoffMinutes,
    base: 0,
    openingSkipped: false,
    ...(state.sharedShift.blocked ? { blindOpening: { status: 'pending' } } : {}),
  };
}

function publicPromotion(promotion: Promotion): Promotion {
  // Caja necesita saber si queda un canje disponible sin exponer el cupo ni su contador.
  const maxRedemptions =
    promotion.delivery === 'schedule' && promotion.maxRedemptions !== null
      ? Number(promotion.redemptions < promotion.maxRedemptions)
      : null;
  return { ...promotion, by: '', maxRedemptions, redemptions: 0 };
}

function publicOrder(order: Order): Order {
  const { couponCode, carriedCouponFromId, componentCosts, ...sale } = order;
  return {
    ...sale,
    lines: order.lines.map(({ couponId, appliedRules, ...line }) => ({
      ...line,
      appliedRules: appliedRules
        ?.filter((rule) => !rule.couponId && rule.promotion.delivery === 'schedule')
        .map(({ promotion, quantity, unitAmount }) => ({
          promotion: publicPromotion(promotion),
          quantity,
          unitAmount,
        })),
    })),
  };
}

export function turnMoneyCards(state: State, shift: Shift) {
  const sales = salePayments(
    state,
    state.orders.filter((order) => order.shiftId === shift.id && isSale(order)),
  );
  const salesTotals = paymentTotals(sales);
  const payments = sales.filter((item) => item.amount > 0);
  const methods = closingPaymentMethods(state, shift.id);
  const closingAccounts = new Set(methods.map(({ account }) => account.id));
  for (const account of state.locations)
    if (Object.hasOwn(salesTotals.byAccount, account.id) && !closingAccounts.has(account.id))
      methods.push({ id: `transfer:${account.id}`, account });
  const expenses = state.expenses.filter(
    (item) => item.shiftId === shift.id && (item.status === 'approved' || item.status === 'pending'),
  );
  const handoffs = state.transfers.filter(
    (item) =>
      item.status !== 'cancelled' &&
      (!item.profitShare || !!item.executedAt) &&
      (item.from === `cash:${shift.id}` ||
        item.to === `cash:${shift.id}` ||
        item.executionShiftId === shift.id),
  );
  const pending = handoffs.filter((item) => item.status !== 'confirmed');
  const approved = handoffs.filter((item) => item.status === 'confirmed');
  const expenseCard = (id: string, name: string, items: typeof expenses, confirmed: boolean) => ({
    id,
    name,
    amount: items.reduce((sum, item) => sum + item.amount, 0),
    count: items.length,
    confirmed: confirmed ? items.length : 0,
  });
  const cashPayments = payments.filter((item) => paymentMethod(item) === 'cash').length;
  return [
    {
      id: 'cash',
      name: 'Ventas netas en efectivo',
      amount: salesTotals.cash,
      count: cashPayments,
      confirmed: cashPayments,
    },
    ...methods.map(({ id, account }) => {
      const items = payments.filter(
        (item) => paymentMethod(item) === 'transfer' && item.accountId === account.id,
      );
      const confirmed = items.filter((item) => {
        const mark = shift.operationsReview?.verifiedTransfers?.[item.id];
        return mark && !mark.missing;
      }).length;
      return {
        id,
        name: `Ventas · ${account.name}`,
        amount: salesTotals.byAccount[account.id] ?? 0,
        count: items.length,
        confirmed,
      };
    }),
    expenseCard(
      'expenses-pending',
      'Gastos sin aprobar',
      expenses.filter((item) => item.status === 'pending'),
      false,
    ),
    expenseCard(
      'expenses-approved',
      'Gastos aprobados',
      expenses.filter((item) => item.status === 'approved'),
      true,
    ),
    {
      id: 'handoffs-pending',
      name: 'Movimientos de efectivo sin aprobar',
      amount: pending.reduce((sum, item) => sum + item.amount, 0),
      count: pending.length,
      confirmed: 0,
    },
    {
      id: 'handoffs-approved',
      name: 'Movimientos de efectivo aprobados',
      amount: approved.reduce((sum, item) => sum + (item.receivedAmount ?? item.amount), 0),
      count: approved.length,
      confirmed: approved.length,
    },
  ];
}

/** Allowlist the operational data sent to a cashier or assistant, including the offline copy. */
export function employeeView(full: State, actor: Actor, at = new Date().toISOString()): State {
  const safe = initialState();
  safe.ownPayrollSchedule = ownPayrollSchedule(full, actor.id, at);
  const settings = full.settings[0];
  const active = full.shifts.find((shift) => shift.status === 'open') ?? operatingShift(full);
  const orderAssistant = isOrderAssistant(actor, full);
  const isCashier = active?.cashierId === actor.id && !orderAssistant;
  const onShift = (record: { shiftId?: string; openedAt: string }) =>
    !!active &&
    isCashier &&
    hasPermission(actor, 'inventory') &&
    (record.shiftId ? record.shiftId === active.id : !!active.openedAt && record.openedAt >= active.openedAt);
  if (active && !settings.auditId && !shiftBlocksSales(active)) {
    if (full.cupBalances || (!full.sharedShift && !full.ownTurnSummary)) {
      const balances = cupBalances(full);
      safe.cupBalances = Object.fromEntries(
        full.sizes
          .filter((size) => size.active && usesCupPackages(size))
          .map((size) => ['cup:' + size.id, balances['cup:' + size.id] ?? 0]),
      );
      safe.cupsNeedingPackage = full.sizes
        .filter((size) => (safe.cupBalances!['cup:' + size.id] ?? Infinity) <= 0)
        .map((size) => size.id);
    } else if (full.cupsNeedingPackage) {
      safe.cupsNeedingPackage = full.cupsNeedingPackage;
    }
  }
  const audit = settings.auditRequest;
  safe.settings = [
    {
      id: settings.id,
      v4Enabled: settings.v4Enabled,
      v5: settings.v5 && {
        ...settings.v5,
        scheduledCatalog: settings.v5.scheduledCatalog?.map((item) => ({
          ...item,
          payload: item.payload.action === 'candy' ? { ...item.payload, cost: 0 } : item.payload,
        })),
        supplyCatalog: settings.v5.supplyCatalog?.map((c) => ({ ...c, cost: 0 })),
        presentations: settings.v5.presentations?.map((p) => ({ ...p, cost: 0 })),
      },
      v4: settings.v4Enabled
        ? {
            candies: settings.v4?.candies?.map((c) => ({ ...c, cost: 0 })),
            recipes: settings.v4?.recipes,
            additionRecipes: settings.v4?.additionRecipes,
          }
        : undefined,
      version: settings.version,
      operatingCutoffs: settings.operatingCutoffs,
      businessName: settings.businessName,
      cupPackageUnits: settings.cupPackageUnits,
      bagOunces: settings.bagOunces,
      supplies: settings.supplies,
      candyPrices: settings.candyPrices,
      expenseLimit: settings.expenseLimit,
      expenseCategories: settings.expenseCategories,
      purchase:
        isCashier && hasPermission(actor, 'expenses') && settings.purchase?.suppliers
          ? {
              suppliers: settings.purchase.suppliers
                .filter(({ active }) => active !== false)
                .map(({ id, name, city, categories }) => ({ id, name, city, categories })),
            }
          : undefined,
      maxClosingBase: settings.maxClosingBase ?? settings.cashLimit,
      scheduledSurpriseAudit: settings.scheduledSurpriseAudit?.scope
        ? {
            id: settings.scheduledSurpriseAudit.id,
            at: settings.scheduledSurpriseAudit.at,
            scope: settings.scheduledSurpriseAudit.scope,
            by: '',
            selection: { cash: false, items: [], payments: [] },
          }
        : settings.scheduledSurpriseAudit,
      auditId: settings.auditId,
      openingChecklist:
        isCashier && (active.blindOpening?.depth || (audit?.opening && !active.openingCountId))
          ? settings.openingChecklist
          : undefined,
      closingChecklist: isCashier && active.blindOpening?.depth ? settings.closingChecklist : undefined,
      auditRequest:
        audit && audit.shiftId === active?.id && isCashier
          ? {
              id: audit.id,
              shiftId: audit.shiftId,
              cash: audit.cash,
              items: audit.items,
              payments: [],
              opening: audit.opening,
              scope: audit.scope,
              moment: audit.moment,
              attempts: audit.attempts,
              countFields: audit.countFields,
              tanks: audit.tanks,
              openBags: audit.openBags,
              at: audit.at,
              by: '',
            }
          : undefined,
      // The domain expects the full settings shape for admin commands. Employees only use these fields.
    } as State['settings'][number],
  ];
  safe.flavors = full.flavors;
  safe.sizes = full.sizes;
  safe.todayCups = full.todayCups ?? todayData(full, at).cups;
  safe.orders = full.orders
    .filter(
      (order) =>
        order.shiftId === active?.id &&
        ((!orderAssistant && order.cashHandoff !== 'draft') || order.sellerId === actor.id),
    )
    .map(publicOrder);
  if (!orderAssistant) safe.orderPaymentMethods = orderPaymentLabels(full, safe.orders);
  if (actor.registerAuthorizedBy) {
    safe.registerClosingPending =
      full.registerClosingPending ||
      full.shifts.some(
        (shift) =>
          !archivedShiftReview(full, shift) &&
          ['pending', 'returned'].includes(shift.closingReview?.status ?? ''),
      );
  }
  safe.shifts = full.shifts
    .filter((shift) => shift.cashierId === actor.id)
    .map(
      (shift) =>
        ({
          id: shift.id,
          cashReturnAllowance:
            shift.closingCountId || shift.blindClosing?.countIds?.length
              ? shift.cashReturnAllowance
              : undefined,
          v5GlobalCountIds: shift.v5GlobalCountIds,
          v5GlobalStatus: shift.v5GlobalStatus,
          v5GlobalRequestId: shift.v5GlobalRequestId,
          cashierId: actor.id,
          deviceId: shift.deviceId,
          businessDate: shift.businessDate,
          scheduledOpening: shift.scheduledOpening,
          operationalCutoffMinutes: shift.operationalCutoffMinutes,
          operationalExpiresAt: shift.operationalExpiresAt,
          requestedAt: shift.requestedAt,
          rejectionNotes: shift.rejectionNotes,
          openedAt: shift.openedAt,
          closedAt: shift.closedAt,
          status: shift.status,
          openingSkipped: shift.openingSkipped,
          openingCountId: shift.openingCountId,
          closingCountMode: shift.closingCountMode,
          reconcileClosingId: shift.reconcileClosingId,
          previousRegisterShiftId: shift.previousRegisterShiftId,
          closingSupplies: shift.closingSupplies,
          visibleClosing: shift.visibleClosing,
          v4ClosingStarted: shift.v4ClosingStarted,
          closingCountId:
            shift.blindOpening?.depth || shift.visibleClosing ? shift.closingCountId : undefined,
          closingFlow: shift.closingFlow,
          closingReview: shift.closingReview && {
            status: shift.closingReview.status,
            ...(hasPosteriorClosingReview(shift) && { posteriorReview: true }),
            ...(shift.closingReview.automatic && { automatic: true, at: shift.closingReview.at }),
            notes: shift.closingReview.notes,
            ...(shift.blindOpening?.depth || shift.visibleClosing
              ? { countId: shift.closingReview.countId }
              : {}),
          },
          blindOpening: shift.operationsReview?.openingResolution
            ? { status: 'reviewed', depth: shift.blindOpening?.depth }
            : shift.blindOpening && {
                status: shift.blindOpening.status,
                depth: shift.blindOpening.depth,
                items: shift.blindOpening.items,
                selection: shift.blindOpening.selection,
                countIds: shift.blindOpening.countIds,
                ...(shift.id === active?.id && shift.blindOpening.audit
                  ? {
                      audit: {
                        id: shift.blindOpening.audit.id,
                        cash: shift.blindOpening.audit.cash,
                        items: shift.blindOpening.audit.items,
                      },
                    }
                  : {}),
              },
          blindClosing:
            shift.blindClosing &&
            (shift.blindOpening?.depth || shift.visibleClosing
              ? shift.blindClosing
              : { status: shift.blindClosing.status }),
        }) as Shift,
    );
  if (active && !isCashier)
    safe.sharedShift = {
      businessDate: shiftBusinessDate(full, active!),
      operationalExpiresAt: shiftExpiresAt(full, active!),
      operationalCutoffMinutes: active!.operationalCutoffMinutes,
      id: active.id,
      blocked:
        full.sharedShift?.blocked ||
        shiftBlocksSales(active) ||
        ['recount', 'ready'].includes(active.blindClosing?.status ?? '') ||
        (!!active.blindOpening &&
          !['authorized', 'matched', 'reviewed'].includes(active.blindOpening.status)),
    };
  const syncReviews = full.requests.filter((request) => request.type === 'sync' && request.by === actor.id);
  safe.resolvedSyncIds =
    full.resolvedSyncIds ??
    syncReviews.filter((request) => request.status !== 'pending').map((request) => request.id);
  safe.pendingSyncReviewIds =
    full.pendingSyncReviewIds ??
    syncReviews.filter((request) => request.status === 'pending').map((request) => request.id);
  if (settings.v4Enabled) {
    safe.merchandiseArrivals = merchandiseArrivals(full, actor);
    safe.shipments = full.shipments
      .filter((s) => s.status === 'in_transit' || s.status === 'partial')
      .map((s) => ({
        ...s,
        by: '',
        expenseId: undefined,
        evidenceId: undefined,
        notes: '',
        items: s.items.map(({ article, quantity }) => ({ article, quantity, unitCost: 0 })),
      }));
    safe.receipts = full.receipts
      .filter((r) => safe.shipments.some((s) => s.id === r.shipmentId))
      .map((r) => ({
        id: r.id,
        shipmentId: r.shipmentId,
        by: r.by === actor.id ? r.by : '',
        at: r.at,
        items: r.items,
        damaged: r.damaged,
        missing: r.missing,
        expected: r.expected,
        evidenceId: '',
        notes: '',
      }));
  }
  if (orderAssistant) {
    safe.shifts = [];
    return safe;
  }
  safe.locations = full.locations
    .filter(
      (location) =>
        actor.role !== 'apoyo' && location.active && location.type === 'bank' && location.receivesSales,
    )
    .map(
      ({ id, name, type, bank, account, active, receivesSales }) =>
        ({
          id,
          name,
          type,
          bank,
          account,
          active,
          receivesSales,
        }) as State['locations'][number],
    );
  if (isCashier) {
    if (actor.role === 'encargado') {
      if (hasPermission(actor, 'inventory')) {
        if (!settings.v4Enabled)
          safe.shipments = full.shipments
            .filter((item) => item.status === 'in_transit' || item.status === 'partial')
            .map(({ id, from, supplier, at, status }) => ({
              id,
              from,
              supplier,
              at,
              status,
              by: '',
              items: [],
              notes: '',
            }));
        if (!settings.v4Enabled)
          safe.receipts = full.receipts
            .filter((item) => item.by === actor.id && !!active.openedAt && item.at >= active.openedAt)
            .map(({ id, shipmentId, by, at, items, damaged, evidenceId, notes }) => ({
              id,
              shipmentId,
              by,
              at,
              items,
              damaged,
              evidenceId,
              notes,
            }));
      }
      if (hasPermission(actor, 'expenses')) {
        const cashExpenses = full.expenses.filter(
          (item) => item.source === 'cash' && item.shiftId === active.id,
        );
        safe.expenses = cashExpenses
          .filter((item) => !item.payroll)
          .map(({ splits: _splits, shipmentIds: _shipmentIds, ...item }) => item);
        const payments = new Map<string, State['expenses'][number]>();
        for (const expense of cashExpenses) {
          if (!expense.payroll || expense.status !== 'approved') continue;
          const payment = payments.get(expense.at);
          if (payment) payment.amount += expense.amount;
          else
            payments.set(expense.at, {
              id: expense.id,
              by: '',
              at: expense.at,
              shiftId: active.id,
              amount: expense.amount,
              status: 'approved',
              source: 'cash',
              category: 'Nómina',
              supplier: '',
              notes: '',
            });
        }
        safe.expenses.push(...payments.values());
      }
      safe.transferDestinations = full.transferDestinations;
      safe.cashHandoffs =
        full.cashHandoffs ??
        full.transfers
          .filter((item) => item.type === 'transfer' && item.from === `cash:${active.id}`)
          .map(({ id, to, amount, status, notes, at }) => ({ id, to, amount, status, notes, at }));
      if (hasPermission(actor, 'transfers')) {
        const drawer = `cash:${active.id}`;
        safe.cashProfitShares =
          full.cashProfitShares ??
          full.transfers.flatMap((item) => {
            if (
              !isProfitLine(item) ||
              !isPendingProfitAttempt(full, item) ||
              item.profitShare.approvals.length !== 2 ||
              (item.profitShare.returnsFunds ? item.to : item.from) !== drawer
            )
              return [];
            const share = item.profitShare;
            return [
              {
                id: item.id,
                recipientId: item.recipientId,
                period: share.period,
                amount: item.amount,
                returnsFunds: share.returnsFunds,
              },
            ];
          });
      }
    }
    const totals = new Map((full.transferSummary ?? []).map(({ name, amount }) => [name, amount]));
    for (const payment of full.payments) {
      if (payment.shiftId !== active.id || payment.method !== 'transfer' || !payment.accountId) continue;
      const name =
        full.locations.find((location) => location.id === payment.accountId)?.name ?? 'Transferencia';
      totals.set(name, (totals.get(name) ?? 0) + payment.amount);
    }
    safe.transferSummary = [...totals].map(([name, amount]) => ({ name, amount }));
  }
  safe.promotions = full.promotions
    .filter((promotion) => promotion.delivery === 'schedule')
    .map(publicPromotion);
  safe.packages = full.packages
    .filter((item) => onShift(item))
    .map(
      (item) =>
        ({
          id: item.id,
          sizeId: item.sizeId,
          openedAt: item.openedAt,
          by: item.by,
          voidedAt: item.voidedAt,
          openingVoid: item.openingVoid,
          openingVoidBlock: openingBlock(full, item),
          openingVoidChecked: true,
          shiftId: item.shiftId ?? active?.id,
        }) as State['packages'][number],
    );
  safe.bags = full.bags
    .filter((item) => onShift(item))
    .map(
      (item) =>
        ({
          id: item.id,
          flavorId: item.flavorId,
          openedAt: item.openedAt,
          by: item.by,
          voidedAt: item.voidedAt,
          openingVoid: item.openingVoid,
          openingVoidBlock: openingBlock(full, item),
          openingVoidChecked: true,
          candyLot: item.candyLot && {
            candyId: item.candyLot.candyId,
            presentationId: item.candyLot.presentationId,
          },
          shiftId: item.shiftId ?? active?.id,
        }) as State['bags'][number],
    );
  const openingIds = new Set([...safe.bags, ...safe.packages].map((b) => b.id));
  safe.requests.push(
    ...full.requests
      .filter((r) => r.type === 'opening_void' && openingIds.has(r.referenceId ?? ''))
      .map((r) => ({ ...r })),
  );
  safe.attachments = full.attachments
    .filter((item) => item.by === actor.id)
    .map(({ path, sha256, ...item }) => item);
  safe.paymentChangeOrderIds =
    full.paymentChangeOrderIds ??
    full.requests
      .filter(
        (request) =>
          request.by === actor.id && request.type === 'payment_change' && request.status === 'pending',
      )
      .flatMap((request) =>
        request.referenceId && safe.orders.some((order) => order.id === request.referenceId)
          ? [request.referenceId]
          : [],
      );
  const ownShifts = new Set(safe.shifts.map((shift) => shift.id));
  const visibleShifts = full.shifts.filter(
    (shift) => ownShifts.has(shift.id) && !archivedShiftReview(full, shift),
  );
  safe.shifts = safe.shifts.filter((shift) => visibleShifts.some((item) => item.id === shift.id));
  const closingCounts = new Set(
    visibleShifts
      .filter((shift) => shift.blindOpening?.depth || shift.visibleClosing)
      .flatMap((shift) => [
        ...(shift.blindClosing?.countIds ?? []),
        shift.closingReview?.countId,
        ...(shift.closingFlow?.versions.map((version) => version.countId) ?? []),
      ]),
  );
  safe.counts = full.counts.filter(
    (count) =>
      closingCounts.has(count.id) ||
      (count.kind === 'opening' && visibleShifts.some((s) => s.blindOpening?.countIds?.includes(count.id))) ||
      (count.global &&
        count.by === actor.id &&
        full.shifts.some((s) => s.v5GlobalCountIds?.includes(count.id))),
  );
  safe.ownTurnSummary =
    full.ownTurnSummary ??
    visibleShifts
      .filter((shift) => ['open', 'closed', 'provisional'].includes(shift.status) || shift.closingFlow)
      .map((shift) => {
        // La vista compacta trae ya sumados los pagos de los turnos liquidados.
        const folded = full.staffHistory?.shiftPayments[shift.id];
        const totals = folded
          ? { cash: folded.cash, transfer: folded.transfer, byAccount: Object.fromEntries(folded.accounts) }
          : paymentsByMethod(full, shift.id);
        const payments = [
          { name: 'Efectivo', amount: totals.cash },
          { name: 'Transferencias', amount: totals.transfer },
        ];
        const transferAccounts = Object.entries(totals.byAccount).map(([id, amount]) => ({
          name: full.locations.find((item) => item.id === id)?.name ?? 'Cuenta archivada',
          amount,
        }));
        // De un turno liquidado el empleado solo ve el total en «Mis turnos»: no se recalcula el resto.
        if (folded || settledShift(shift))
          return { shiftId: shift.id, sizes: [], payments, transferAccounts, expenses: 0, handoffs: [] };
        const pending = pendingCashExpenses(full, shift.id);
        return {
          shiftId: shift.id,
          cards: turnMoneyCards(full, shift),
          sizes: [...shiftSales(full, shift).unitsBySize].map(([id, quantity]) => ({
            name: full.sizes.find((item) => item.id === id)?.name ?? id,
            quantity,
          })),
          payments,
          transferAccounts,
          expectedCash:
            !shift.blindOpening || ['matched', 'authorized', 'reviewed'].includes(shift.blindOpening.status)
              ? cashExpected(full, shift.id) -
                pending.filter((item) => !expensePaid(item)).reduce((sum, expense) => sum + expense.amount, 0)
              : undefined,
          expenses: full.expenses
            .filter(
              (expense) =>
                expense.shiftId === shift.id &&
                (expense.status === 'approved' || expense.status === 'pending'),
            )
            .reduce((total, expense) => total + expense.amount, 0),
          pendingCashExpenses: {
            count: pending.length,
            amount: pending.reduce((total, expense) => total + expense.amount, 0),
          },
          handoffs: full.transfers
            .filter(
              (transfer) =>
                transfer.from === `cash:${shift.id}` && (!transfer.profitShare || !!transfer.executedAt),
            )
            .map((transfer) => ({
              id: transfer.id,
              locationId: transfer.to,
              destination: transfer.profitShare
                ? 'Reparto de utilidades'
                : (full.locations.find((location) => location.id === transfer.to)?.name ??
                  'Destino archivado'),
              amount: transfer.receiptCorrection
                ? (transfer.receivedAmount ?? transfer.amount)
                : transfer.amount,
              status: transfer.status,
            })),
        };
      });
  if (settings.v4Enabled)
    safe.ownTurnSummary = safe.ownTurnSummary?.map((summary) => {
      const shift = full.shifts.find((s) => s.id === summary.shiftId);
      const firstSent = !!shift?.closingCountId || !!shift?.blindClosing?.countIds?.length;
      if (firstSent) return summary;
      return {
        ...summary,
        cards: summary.cards?.filter((card) => card.id.startsWith('transfer:')),
        payments: summary.payments.filter((payment) => payment.name !== 'Efectivo'),
        expectedCash: undefined,
        expenses: 0,
        handoffs: [],
      };
    });
  safe.ownPaymentChanges =
    full.ownPaymentChanges ??
    full.requests
      .filter(
        (request) =>
          request.by === actor.id && request.type === 'payment_change' && !archivedRequest(full, request),
      )
      .map((request) => ({
        id: request.id,
        at: request.at,
        status: request.status,
        notes: request.notes,
        resolutionNotes: request.resolutionNotes,
        withdrawnAt: request.withdrawnAt,
        withdrawable: !withdrawBlock(full, actor, request),
        orderNumber: full.orders.find((order) => order.id === request.referenceId)?.number,
      }));
  safe.ownRequests =
    full.ownRequests ??
    full.requests
      .filter(
        (request) =>
          request.by === actor.id &&
          !request.liquidAlert &&
          !['payment_change', 'shift_explanation', 'sync', 'change'].includes(request.type) &&
          !archivedRequest(full, request),
      )
      .map((request) => ({
        id: request.id,
        type: request.type,
        at: request.at,
        status: request.status,
        notes: request.notes,
        resolutionNotes: request.resolutionNotes,
        withdrawnAt: request.withdrawnAt,
        withdrawable: !withdrawBlock(full, actor, request),
      }));
  safe.shiftReviewPrompt =
    full.shiftReviewPrompt ??
    full.requests
      .filter(
        (request) =>
          request.type === 'shift_explanation' &&
          request.status === 'pending' &&
          !!request.referenceId &&
          ownShifts.has(request.referenceId) &&
          !archivedRequest(full, request),
      )
      .map(({ id, notes, at }) => ({ id, notes, at }));
  const liquidAlerts = new Set(full.requests.filter((r) => r.liquidAlert).map((r) => r.id));
  safe.ownRequests = safe.ownRequests?.filter((r) => !liquidAlerts.has(r.id));
  safe.requests = safe.requests.filter((r) => !r.liquidAlert && !liquidAlerts.has(r.id));
  safe.notifications = safe.notifications.filter(
    (n) => n.type !== 'liquid_alert' && !liquidAlerts.has(n.referenceId ?? ''),
  );
  safe.counts = safe.counts.map((c) => ({
    ...c,
    expectedItems: Object.fromEntries(
      Object.entries(c.expectedItems ?? {}).filter(([k]) => !k.startsWith('liquid:')),
    ),
    differences: Object.fromEntries(
      Object.entries(c.differences ?? {}).filter(([k]) => !k.startsWith('liquid:')),
    ),
  }));
  safe.counts = safe.counts.map((count) =>
    count.auditScope ||
    (full.shifts.some((s) => s.id === count.shiftId && s.blindOpening?.selection) && count.kind === 'opening')
      ? {
          ...count,
          expectedCash: undefined,
          expectedItems: {},
          difference: undefined,
          differences: {},
          expectedPayments: undefined,
          paymentDifferences: undefined,
          requestedBy: count.auditScope ? undefined : count.requestedBy,
          auditReferenceCountId: count.auditScope ? undefined : count.auditReferenceCountId,
          auditBookItems: undefined,
        }
      : count,
  );
  return safe;
}
