import { applyClosingCorrections } from './v4-closing.ts';
import { archivedShiftReview } from './closing-archive.ts';
import {
  articles,
  assert,
  cashExpected,
  closingExpectedCash,
  eventId,
  pendingCashExpenses,
  quantity,
  stockBalances,
} from './engine.ts';
import { businessDay } from './business-date.ts';
import { purchaseAdjustedCount } from './expense-correction.ts';
import { componentCost } from './v4-catalog.ts';
import type { Count, Shift, State } from './types.ts';
import { isGlobalCountApproved } from './v5-inventory.ts';
import {
  addMerma,
  applyV4OrderCandy,
  servedCupLoss,
  unmeasuredServedComponents,
  v4Move,
  v4Note,
  v4Notify,
  type V4Context,
} from './v4-runtime.ts';
import type { ClosingProposal } from './v4-types.ts';

export function canCorrectTurn(state: State, shift: Shift, adminId: string) {
  return (
    shift.status === 'closed' &&
    shift.cashierId !== adminId &&
    !!shift.closingCountId &&
    !archivedShiftReview(state, shift) &&
    shift.v4Reviews?.at(-1)?.status !== 'pending'
  );
}
export function canApproveTurnCorrection(
  state: State,
  shift: Shift,
  proposal: ClosingProposal,
  adminId: string,
) {
  return (
    proposal.status === 'pending' &&
    proposal.by !== adminId &&
    shift.cashierId !== adminId &&
    !proposal.turnCorrection?.money.some(
      (item) =>
        item.after < item.before &&
        state.locations.some((location) => location.id === item.account && location.custodianId === adminId),
    )
  );
}

function instrumentCount(state: State, count: Count, article: string, includeMorning = true) {
  const shift = state.shifts.find((item) => item.id === count.shiftId);
  if (
    includeMorning &&
    article.startsWith('liquid:') &&
    count.morningReadings?.tanks.some((reading) => reading.flavorId === article.slice(7))
  )
    return true;
  if (!Object.hasOwn(count.items, article)) return false;
  if (count.global) return isGlobalCountApproved(state, count);
  if (shift?.closingReview?.countId === count.id && shift.closingReview.status === 'approved') return true;
  if (
    shift?.openingCountId === count.id &&
    ['matched', 'reviewed'].includes(shift.blindOpening?.status ?? '')
  )
    return true;
  return (
    !!shift?.operationsReview?.countResolutions?.[count.id] ||
    state.requests.some(
      (request) =>
        request.referenceId === count.id &&
        request.type === 'difference' &&
        request.status === 'approved' &&
        !request.liquidAlert &&
        !request.merma,
    )
  );
}

export function inventoryCountedAfter(state: State, article: string, cutoff: string, includeMorning = true) {
  return (
    state.counts.some(
      (count) =>
        (count.cutoffAt ?? count.at) > cutoff && instrumentCount(state, count, article, includeMorning),
    ) ||
    (article.startsWith('liquid:') &&
      state.requests.some((request) => {
        const alert = request.liquidAlert;
        return alert?.flavorId === article.slice(7) && !!alert.reading && alert.reading.measuredAt > cutoff;
      }))
  );
}

export function nextOpeningReview(state: State, shift: Shift) {
  if (!shift.closedAt) return;
  const next = state.shifts
    .filter(
      (item) => item.id !== shift.id && item.requestedAt >= shift.closedAt! && item.status !== 'rejected',
    )
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
  if (!next || !['review', 'authorized', 'audit', 'recount'].includes(next.blindOpening?.status ?? ''))
    return;
  return next;
}

export function assertOpeningReviewed(state: State, shift: Shift, articles: Iterable<string>) {
  const next = nextOpeningReview(state, shift);
  if (!next) return;
  const keys = new Set(articles);
  const pending = state.counts.some(
    (count) =>
      count.shiftId === next.id &&
      (count.kind === 'opening' || next.blindOpening?.auditCountIds?.includes(count.id)) &&
      (Object.keys(count.items).some((id) => keys.has(id) && !instrumentCount(state, count, id)) ||
        count.morningReadings?.tanks.some((reading) => keys.has('liquid:' + reading.flavorId))),
  );
  assert(
    !pending,
    `Primero resuelve el conteo de apertura del ${businessDay(next.requestedAt)}. Después corrige este turno.`,
    'OPENING_REVIEW_REQUIRED',
  );
}

function paymentBalances(state: State, shiftId: string) {
  const results: Record<string, number> = { cash: 0 };
  for (const payment of state.payments.filter((item) => item.shiftId === shiftId)) {
    const id = payment.method === 'transfer' ? (payment.accountId ?? 'transfer') : 'cash';
    results[id] = (results[id] ?? 0) + payment.amount;
  }
  return results;
}

function normalizeEntries(ctx: V4Context, shift: Shift) {
  const { state, command } = ctx;
  const input = command.payload.entries;
  assert(Array.isArray(input) && input.length > 0 && input.length <= 30, 'Registra entre 1 y 30 hallazgos.');
  const corrections: Record<string, unknown>[] = [];
  const findings = new Map<string, { delta: number; closed: boolean; mermaId?: string }>();
  const allowedArticles = new Set(articles(state).map((item) => item.id));
  const notes = v4Note(command.payload.notes);
  for (const row of input) {
    assert(row && typeof row === 'object', 'Hallazgo inválido.');
    if (row.kind === 'shortage' || row.kind === 'surplus') {
      assert(
        allowedArticles.has(row.article) || row.article === 'cash',
        'Selecciona el artículo del hallazgo.',
      );
      const amount = quantity(row.quantity, 'Cantidad', row.article === 'cash' ? 1_000_000_000 : 1_000_000);
      if (/^(cup|package|sealed_bag|candy_pack):/.test(row.article) || row.article === 'cash')
        assert(Number.isInteger(amount), 'Registra una cantidad entera.');
      if (
        row.kind === 'shortage' &&
        state.settings[0].v5?.activatedAt &&
        /^(sealed_bag|candy_pack):/.test(row.article)
      ) {
        assert(amount <= 100, 'Registra hasta 100 aperturas por artículo.');
        for (let index = 0; index < amount; index++)
          corrections.push({ kind: 'opening_add', article: row.article, at: shift.closedAt, notes });
        continue;
      }
      assert(!findings.has(row.article), 'Incluye una sola diferencia por artículo.');
      findings.set(row.article, {
        delta: row.kind === 'shortage' ? -amount : amount,
        closed: row.kind === 'shortage' && row.recoverable === 'no',
        ...(row.kind === 'surplus' && row.mermaId ? { mermaId: String(row.mermaId) } : {}),
      });
    } else if (row.kind === 'opening_add') {
      assert(
        allowedArticles.has(row.article) && /^(package|sealed_bag|candy_pack):/.test(row.article),
        'Selecciona qué se abrió.',
      );
      const amount = quantity(row.quantity, 'Cantidad de paquetes o bolsas', 100);
      assert(Number.isInteger(amount), 'Registra paquetes o bolsas completos.');
      const stamp = Date.parse(row.at ?? shift.closedAt ?? '');
      assert(Number.isFinite(stamp), 'Indica una hora válida.');
      const at = new Date(stamp).toISOString();
      for (let i = 0; i < amount; i++)
        corrections.push({
          kind: row.kind,
          article: row.article,
          at,
          notes,
          packageHint: row.packageHint === true,
        });
    } else {
      assert(['sale_add', 'sale_void', 'sale_change', 'payment'].includes(row.kind), 'Selecciona qué pasó.');
      if (row.kind === 'sale_add' || row.kind === 'payment')
        assert(['cash', 'transfer'].includes(row.method), 'Selecciona el medio de pago.');
      if (row.kind === 'sale_change')
        assert(
          row.sizeId || row.flavorId || (Array.isArray(row.flavorIds) && row.flavorIds.length),
          'Indica el tamaño o los sabores correctos.',
        );
      corrections.push({
        kind: row.kind,
        notes,
        sizeId: row.sizeId,
        orderId: row.orderId,
        lineId: row.lineId,
        alcohol: row.alcohol === true,
        flavorId: row.kind === 'sale_add' ? 'bomba' : row.flavorId,
        flavorIds: row.kind === 'sale_change' ? row.flavorIds : undefined,
        unitPrice: row.unitPrice,
        method: row.method,
        accountId: row.accountId,
        verified: row.verified === true,
      });
    }
  }
  return { corrections, findings, notes };
}

function writeTurnCorrection(ctx: V4Context, proposal: ClosingProposal, original: Count, shift: Shift) {
  const { state, command, actor, at } = ctx;
  const before = structuredClone(state);
  const adjusted = purchaseAdjustedCount(state, original);
  const { corrections, findings } = normalizeEntries(ctx, shift);
  proposal.corrections = corrections;
  proposal.findings = Object.fromEntries(Array.from(findings, ([id, finding]) => [id, finding.delta]));
  const cutoff = original.cutoffAt ?? shift.closedAt ?? original.at;
  const todayBefore = stockBalances(state);
  const stockIds = new Set(state.stock.map((item) => item.id));
  applyClosingCorrections(ctx, shift, original, proposal, corrections);
  applyV4OrderCandy(before, ctx);
  const operations: Record<string, number> = {};
  for (const item of state.stock.filter((move) => !stockIds.has(move.id)))
    operations[item.article] = (operations[item.article] ?? 0) + item.quantity;
  const originalItems = { ...adjusted.expectedItems };
  for (const id of new Set([...Object.keys(operations), ...findings.keys()]))
    if (id !== 'cash') originalItems[id] ??= stockBalances(before, cutoff)[id] ?? 0;
  for (const [id, delta] of Object.entries(operations))
    proposal.expected.items[id] = originalItems[id] + delta;
  const physical = { ...adjusted.items };
  for (const [id, finding] of findings)
    if (id !== 'cash') physical[id] = (proposal.expected.items[id] ?? originalItems[id]) + finding.delta;
  const keys = new Set([
    ...Object.keys(operations),
    ...findings.keys(),
    ...(proposal.posterior ? [] : Object.keys(physical)),
  ]);
  const inventory: NonNullable<ClosingProposal['turnCorrection']>['inventory'] = [];
  const losses: NonNullable<ClosingProposal['turnCorrection']>['losses'] = [];
  const matchedOpenings: NonNullable<ClosingProposal['turnCorrection']>['matchedOpenings'] = [];
  for (const article of new Set(
    corrections.filter((row) => row.kind === 'opening_add').map((row) => String(row.article)),
  )) {
    let remaining = corrections.filter((row) => row.kind === 'opening_add' && row.article === article).length;
    for (const request of state.requests) {
      const loss = request.merma;
      if (
        !loss ||
        loss.superseded ||
        loss.shiftId !== shift.id ||
        loss.article !== article ||
        !['open', 'partial'].includes(loss.state) ||
        !remaining
      )
        continue;
      const balance = loss.quantity - loss.recoveries.reduce((sum, row) => sum + row.quantity, 0);
      const crossed = Math.min(remaining, balance);
      if (crossed <= 0) continue;
      loss.recoveries.push({
        id: eventId(command, 'opening-loss:' + request.id),
        by: actor.id,
        at,
        kind: 'opening',
        quantity: crossed,
        amount: crossed * loss.unitCost,
        notes: 'Apertura registrada en la corrección del turno.',
        from: proposal.id,
      });
      loss.state = crossed === balance ? 'reconciled' : 'partial';
      matchedOpenings!.push({ article, quantity: crossed, lossId: request.id });
      remaining -= crossed;
    }
  }
  const differences: Record<string, number> = {};
  const servedDeltas: Record<string, number> = {};
  const covered = (id: string) => inventoryCountedAfter(before, id, cutoff);
  const affected = new Set(Object.keys(operations));
  for (const article of keys) {
    const expected = proposal.expected.items[article] ?? originalItems[article] ?? 0;
    const finding = findings.get(article);
    const delta =
      finding?.delta ??
      (!proposal.posterior && Object.hasOwn(physical, article) ? physical[article] - expected : 0);
    const physicalExpected = originalItems[article] ?? 0;
    const appliedOperations = operations[article] ?? 0;
    const countAlreadyApplied = shift.v4EmployeeAdjusted && Object.hasOwn(adjusted.items, article);
    if (article !== 'cash') {
      if (delta) affected.add(article);
      differences[article] = delta;
      const change = covered(article)
        ? 0
        : countAlreadyApplied
          ? appliedOperations + (finding?.delta ?? 0) - (adjusted.differences?.[article] ?? 0)
          : appliedOperations + delta;
      v4Move(ctx, article, change - appliedOperations, 'turn_correction', proposal.id);
      const historical = physicalExpected + appliedOperations + delta;
      if (Math.abs(historical - physicalExpected) > 0.000001 || appliedOperations || finding)
        inventory.push({
          article,
          before: physicalExpected,
          after: historical,
          todayBefore: todayBefore[article] ?? 0,
          todayAfter: (todayBefore[article] ?? 0) + change,
          covered: covered(article),
        });
    }
    if (delta < 0) {
      const loss = servedCupLoss(state, original, article, -delta, cutoff);
      for (const id of Object.keys(loss?.components ?? {})) affected.add(id);
      const unitCost = loss?.unitCost ?? (article === 'cash' ? 1 : componentCost(state, article, cutoff));
      const saleValue = loss?.saleValue ?? (article === 'cash' ? 1 : 0);
      const deductedComponents = unmeasuredServedComponents(before, original, loss?.components ?? {}, cutoff);
      for (const [id, amount] of Object.entries(deductedComponents)) {
        v4Move(ctx, id, -amount, 'merma_served', proposal.id, article);
        servedDeltas[id] = (servedDeltas[id] ?? 0) - amount;
      }
      const closed = !!finding?.closed;
      addMerma(
        ctx,
        {
          type: article === 'cash' ? 'Efectivo' : 'Cierre',
          article,
          quantity: -delta,
          unitCost: unitCost ?? 0,
          saleValue,
          saleBasis: loss?.saleBasis,
          accountingAt: cutoff,
          costMissing: loss?.costMissing ?? unitCost === null,
          shiftId: shift.id,
          sourceId: proposal.id,
          posterior: proposal.posterior,
          ...(loss && { components: loss.components, deductedComponents, costBreakdown: loss.costBreakdown }),
        },
        closed ? proposal.notes : undefined,
      );
      losses.push({
        article,
        quantity: -delta,
        cost: (unitCost ?? 0) * -delta,
        saleValue: saleValue * -delta,
        closed,
      });
    }
    if (finding?.mermaId) {
      const target = state.requests.find(
        (item) => item.id === finding.mermaId && item.merma?.article === article,
      );
      const loss = target?.merma;
      assert(
        loss && !loss.superseded && ['open', 'partial'].includes(loss.state),
        'Selecciona una pérdida abierta del mismo artículo.',
      );
      const remaining = loss.quantity - loss.recoveries.reduce((sum, item) => sum + item.quantity, 0);
      assert(remaining > 0, 'La pérdida ya fue recuperada.');
      loss.recoveries.push({
        id: eventId(command, 'turn-correction-surplus:' + article),
        by: actor.id,
        at,
        kind: 'surplus',
        quantity: Math.min(remaining, delta),
        amount: Math.min(remaining, delta) * loss.unitCost,
        notes: proposal.notes,
        from: proposal.id,
      });
      loss.state = delta >= remaining ? 'reconciled' : 'partial';
    }
  }
  for (const [article, delta] of Object.entries(servedDeltas)) {
    const row = inventory.find((entry) => entry.article === article);
    if (row) {
      row.after += delta;
      row.todayAfter += delta;
    } else {
      const historical = stockBalances(before, cutoff)[article] ?? 0;
      const today = todayBefore[article] ?? 0;
      inventory.push({
        article,
        before: historical,
        after: historical + delta,
        todayBefore: today,
        todayAfter: today + delta,
        covered: false,
      });
    }
  }
  const prePayment = paymentBalances(before, shift.id);
  const postPayment = paymentBalances(state, shift.id);
  const money = [...new Set([...Object.keys(prePayment), ...Object.keys(postPayment)])]
    .map((account) => ({ account, before: prePayment[account] ?? 0, after: postPayment[account] ?? 0 }))
    .filter((entry) => entry.before !== entry.after);
  const cash = money.find((entry) => entry.account === 'cash');
  if (cash) {
    cash.before = cashExpected(before, shift.id, cutoff);
    cash.after = proposal.expected.cash;
  }
  assertOpeningReviewed(before, shift, affected);
  proposal.turnCorrection = { inventory, losses, money, matchedOpenings };
  proposal.count = {
    ...structuredClone(adjusted),
    id: eventId(command, 'turn-correction-count'),
    by: actor.id,
    at,
    revisesId: original.id,
    cutoffAt: cutoff,
    expectedCash: proposal.expected.cash,
    items: physical,
    expectedItems: proposal.expected.items,
    differences,
    difference: findings.get('cash')?.delta ?? (original.cash ?? 0) - proposal.expected.cash,
    notes: proposal.notes,
  };
  proposal.stockIds = state.stock.filter((item) => !stockIds.has(item.id)).map((item) => item.id);
  proposal.orderIds = state.orders
    .filter((item) => !before.orders.some((old) => old.id === item.id))
    .map((item) => item.id);
  proposal.paymentIds = state.payments
    .filter((item) => !before.payments.some((old) => old.id === item.id))
    .map((item) => item.id);
}

export function previewTurnCorrection(ctx: V4Context) {
  const { command, actor, at } = ctx;
  const state = structuredClone(ctx.state);
  const shift = state.shifts.find((item) => item.id === command.payload.shiftId);
  assert(
    actor.role === 'admin' && shift && canCorrectTurn(state, shift, actor.id),
    'Otro administrador debe revisar el turno.',
    'FORBIDDEN',
  );
  const original = state.counts.find((count) => count.id === shift.closingCountId);
  assert(original, 'El turno no tiene conteo de cierre.');
  const posterior = shift.closingReview?.status === 'approved';
  assert(
    posterior || pendingCashExpenses(state, shift.id).length === 0,
    'Resuelve los gastos en efectivo pendientes antes de aprobar el cierre.',
  );
  assert(
    command.payload.action === (posterior ? 'closing_postreview' : 'closing_proposal'),
    'Cambió el estado del turno.',
  );
  const evidenceId =
    (typeof command.payload.evidenceId === 'string' && command.payload.evidenceId) || undefined;
  assert(
    !evidenceId || state.attachments.some((item) => item.id === evidenceId),
    'La foto no está disponible.',
  );
  const proposal: ClosingProposal = {
    id: eventId(command, 'turn-correction'),
    commandId: command.id,
    version: (shift.v4Reviews?.length ?? 0) + 1,
    by: actor.id,
    proposedName: actor.name,
    at,
    notes: v4Note(command.payload.notes),
    status: 'pending',
    posterior,
    evidenceId,
    stagedCommand: structuredClone(command),
    corrections: [],
    openingIds: [],
    stockIds: [],
    orderIds: [],
    paymentIds: [],
    before: { orders: [], payments: [], stock: [], packages: [], bags: [] },
    count: original,
    employeeCountId: original.id,
    expected: {
      cash: closingExpectedCash(state, shift, original),
      items: { ...purchaseAdjustedCount(state, original).expectedItems },
    },
    adjust: true,
  };
  writeTurnCorrection({ ...ctx, state }, proposal, original, shift);
  return proposal;
}

export function stageTurnCorrection(ctx: V4Context) {
  const proposal = previewTurnCorrection(ctx);
  const shift = ctx.state.shifts.find((item) => item.id === ctx.command.payload.shiftId)!;
  proposal.status = 'pending';
  (shift.v4Reviews ??= []).push(proposal);
  v4Notify(ctx, 'cierre', 'Corrección de turno pendiente de otro administrador', shift.id);
  return { referenceId: proposal.id, message: 'Corrección enviada a otro administrador.' };
}

export function approveTurnCorrection(ctx: V4Context, shift: Shift, proposal: ClosingProposal) {
  const before = structuredClone(ctx.state);
  const original = before.counts.find((item) => item.id === proposal.employeeCountId);
  assert(
    original && proposal.stagedCommand && proposal.turnCorrection,
    'La propuesta ya no está disponible.',
  );
  const reviewer = ctx.actor;
  assert(
    canApproveTurnCorrection(ctx.state, shift, proposal, reviewer.id),
    'Otro administrador debe aprobar la salida de esta cuenta.',
    'FORBIDDEN',
  );
  const command = { ...ctx.command, payload: structuredClone(proposal.stagedCommand.payload) };
  const author = { ...reviewer, id: proposal.by, name: proposal.proposedName ?? 'Administrador' };
  const applied = structuredClone(proposal);
  applied.openingIds = [];
  applied.before = { orders: [], payments: [], stock: [], packages: [], bags: [] };
  applied.expected = {
    cash: closingExpectedCash(ctx.state, shift, original),
    items: { ...purchaseAdjustedCount(ctx.state, original).expectedItems },
  };
  writeTurnCorrection({ ...ctx, command, actor: author }, applied, original, shift);
  assert(
    canApproveTurnCorrection(ctx.state, shift, applied, reviewer.id),
    'Otro administrador debe aprobar la salida de esta cuenta.',
    'FORBIDDEN',
  );
  applied.status = 'approved';
  shift.v4Reviews![shift.v4Reviews!.length - 1] = applied;
  ctx.state.counts.push(applied.count);
  if (!proposal.posterior) {
    shift.v4EmployeeAdjusted = true;
    shift.closingReview = {
      ...shift.closingReview,
      status: 'approved',
      countId: applied.count.id,
      by: reviewer.id,
      at: ctx.at,
      notes: applied.reviewNotes,
      inventoryAdjustments: Object.fromEntries(
        applied
          .turnCorrection!.inventory.filter((item) => item.todayBefore !== item.todayAfter)
          .map((item) => [item.article, item.todayAfter - item.todayBefore]),
      ),
    };
  }
  v4Notify(ctx, 'cierre_resuelto', 'Corrección de turno aprobada', shift.id);
}
