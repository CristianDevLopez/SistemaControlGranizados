import { isConsumableSupply } from './supplies.ts';
import { isGlobalCountApproved } from './v5-inventory.ts';
import { assert, eventId, quantity } from './engine.ts';
import { v4Move, v4Note, type V4Context } from './v4-runtime.ts';
import type { Count, State } from './types.ts';

export type SupplyObservation = {
  kind: 'consumption' | 'surplus';
  quantity: number;
  from?: string;
  to: string;
  pending?: boolean;
  corrected?: number;
  recountAt?: string;
  recounted?: boolean;
};

const cutoff = (count: Count) => count.cutoffAt ?? count.at;
const day = 86400000;

export function recordSupplyObservations(state: State, count: Count) {
  const earlier = approvedSupplyCounts(state).filter((item) => cutoff(item) < cutoff(count));
  for (const [article, actual] of Object.entries(count.items)) {
    if (!isConsumableSupply(state, article)) continue;
    recordSupplyObservation(count, article, actual, earlier);
  }
}

function recordSupplyObservation(count: Count, article: string, actual: number, earlier: Count[]) {
  const difference = actual - (count.expectedItems?.[article] ?? 0);
  if (!difference) {
    if (count.supplyObservations) delete count.supplyObservations[article];
    return;
  }
  const previous = earlier.find(
    (item) => Object.hasOwn(item.items, article) && !item.supplyObservations?.[article]?.pending,
  );
  (count.supplyObservations ??= {})[article] = {
    kind: difference < 0 ? 'consumption' : 'surplus',
    quantity: Math.abs(difference),
    from: previous && cutoff(previous),
    to: cutoff(count),
  };
  if (count.differences) count.differences[article] = 0;
}

export function approvedSupplyCounts(state: State) {
  const surplusByCount = new Map<string, NonNullable<Count['supplyObservations']>>();
  const counts = new Map(state.counts.map((count) => [count.id, count]));
  for (const request of state.requests) {
    const result = supplySurplusObservation(request, counts.get(request.referenceId ?? ''));
    if (!result) continue;
    const [article, observation] = result;
    const entries = surplusByCount.get(request.referenceId!) ?? {};
    entries[article] = observation;
    surplusByCount.set(request.referenceId!, entries);
  }
  return state.counts
    .filter(
      (count) =>
        isGlobalCountApproved(state, count) ||
        (!!count.auditScope &&
          state.requests.some(
            (request) =>
              request.referenceId === count.id && request.status === 'approved' && !request.supplySurplus,
          )),
    )
    .map((count) => {
      const observations = surplusByCount.get(count.id);
      return observations
        ? { ...count, supplyObservations: { ...count.supplyObservations, ...observations } }
        : count;
    })
    .sort((a, b) => cutoff(b).localeCompare(cutoff(a)));
}

function supplySurplusObservation(request: State['requests'][number], count?: Count) {
  const surplus = request.supplySurplus;
  if (!surplus || !count) return;
  const article = surplus.article;
  const original = count.supplyObservations?.[article];
  const delta =
    surplus.corrected === undefined
      ? surplus.quantity
      : surplus.corrected - (count.expectedItems?.[article] ?? count.items[article] - surplus.quantity);
  return [
    article,
    {
      kind: delta < 0 ? 'consumption' : 'surplus',
      quantity: Math.abs(delta),
      from: original?.from,
      to: cutoff(count),
      pending: surplus.corrected === undefined,
      corrected: surplus.corrected,
      recountAt: surplus.recountAt,
      recounted: !!request.resolutionId,
    },
  ] as const;
}

export function effectiveSupplyObservations(state: State, count: Count) {
  return {
    ...count.supplyObservations,
    ...Object.fromEntries(
      state.requests.flatMap((request) => {
        if (request.referenceId !== count.id) return [];
        const result = supplySurplusObservation(request, count);
        return result ? [result] : [];
      }),
    ),
  };
}

export function supplyCoverage(state: State, counts: Count[], article: string) {
  const measured = counts.filter(
    (count) => Object.hasOwn(count.items, article) && !count.supplyObservations?.[article]?.pending,
  );
  const [last, previous] = measured;
  if (!last) return undefined;
  const days = previous && (Date.parse(cutoff(last)) - Date.parse(cutoff(previous))) / day;
  const consumption = last.supplyObservations?.[article];
  const estimatedUse = consumption
    ? consumption.kind === 'consumption'
      ? consumption.quantity
      : 0
    : Math.max(0, (last.expectedItems?.[article] ?? last.items[article]) - last.items[article]);
  const weekly = days && days > 0 ? (estimatedUse * 7) / days : undefined;
  const anchor = measured.find((count) => count.global);
  const purchases = anchor
    ? state.stock
        .filter(
          (move) =>
            move.article === article &&
            move.at > cutoff(anchor) &&
            ['receipt', 'receipt_correction', 'expense_purchase', 'purchase_reversal'].includes(move.reason),
        )
        .reduce((total, move) => total + move.quantity, 0)
    : 0;
  const counted = anchor ? (anchor.supplyObservations?.[article]?.corrected ?? anchor.items[article]) : 0;
  const until =
    anchor && weekly && weekly > 0
      ? new Date(
          Date.parse(cutoff(anchor)) + ((Math.max(0, counted + purchases) * 7) / weekly) * day,
        ).toISOString()
      : undefined;
  return {
    quantity: last.supplyObservations?.[article]?.corrected ?? last.items[article],
    at: cutoff(last),
    weekly,
    until,
  };
}

export function supplyAuditAdjustment(ctx: V4Context, count: Count, article: string, delta: number) {
  const { state, actor, command, at } = ctx;
  if (!isConsumableSupply(state, article)) return delta;
  const pending = state.requests.filter(
    (request) =>
      request.status === 'pending' &&
      request.supplySurplus?.article === article &&
      !!request.supplySurplus.recountAt &&
      count.auditMoment === 'next_opening' &&
      request.supplySurplus.recountAt <= cutoff(count),
  );
  for (const request of pending) {
    request.status = 'approved';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
    request.resolutionId = count.id;
    request.resolutionNotes = 'Resuelto con el conteo de apertura.';
  }
  if (delta <= 0 || pending.length) return delta;
  state.requests.push({
    id: eventId(command, 'supply-surplus:' + article),
    type: 'difference',
    referenceId: count.id,
    status: 'pending',
    at,
    by: actor.id,
    notes: 'Revisar insumo con más de lo esperado',
    supplySurplus: { article, quantity: delta },
  });
  return 0;
}

export function resolveSupplySurplus(ctx: V4Context) {
  const { state, actor, command, at } = ctx;
  const { requestId, decision } = command.payload;
  const request = state.requests.find((row) => row.id === requestId && row.status === 'pending');
  const surplus = request?.supplySurplus;
  const count = state.counts.find((row) => row.id === request?.referenceId);
  assert(request && surplus && count, 'El excedente ya no está pendiente.');
  assert(
    decision === 'accept' || decision === 'correct' || decision === 'recount',
    'Elige cómo resolver el excedente.',
  );
  const article = surplus.article;
  if (decision === 'recount') {
    assert(!surplus.recountAt, 'El recuento ya quedó programado.');
    const settings = state.settings[0];
    const scheduled = (settings.nextOpeningAudit ??= {
      id: eventId(command, 'supply-recount'),
      scope: 'custom',
      mode: 'full',
      cash: false,
      by: actor.id,
      at,
      items: [],
      payments: [],
    });
    if (!scheduled.global && scheduled.scope !== 'global' && !scheduled.items.includes(article))
      scheduled.items.push(article);
    if (scheduled.scope !== 'global' && !scheduled.global) scheduled.scope = 'custom';
    surplus.recountAt = at;
    return { referenceId: request.id, message: 'Recuento programado para la próxima apertura.' };
  }
  const notes = decision === 'correct' ? v4Note(command.payload.notes) : 'Excedente confirmado.';
  const corrected =
    decision === 'correct'
      ? quantity(command.payload.counted, 'Cantidad contada', 1_000_000, true)
      : count.items[article];
  assert(Number.isInteger(corrected), 'Registra una cantidad entera.');
  const expected = count.expectedItems?.[article] ?? count.items[article] - surplus.quantity;
  const countedAt = cutoff(count);
  const reportedAt = count.receivedAt ?? count.at;
  const lateAdjustments = state.stock
    .filter(
      (row) =>
        row.article === article &&
        ['supply_count_resolution', 'supply_count_resolution_offset'].includes(row.reason) &&
        row.at <= countedAt &&
        (row.recordedAt ?? row.at) >= reportedAt &&
        !count.stockEventIds?.includes(row.eventId),
    )
    .reduce((sum, row) => sum + row.quantity, 0);
  const delta = corrected - expected - lateAdjustments;
  const next = approvedSupplyCounts(state).findLast(
    (row) =>
      cutoff(row) > countedAt &&
      Object.hasOwn(row.items, article) &&
      !row.supplyObservations?.[article]?.pending,
  );
  surplus.corrected = corrected;
  request.status = 'approved';
  request.reviewedBy = actor.id;
  request.reviewedAt = at;
  request.resolutionNotes = notes;
  if (delta) {
    v4Move({ ...ctx, at: countedAt }, article, delta, 'supply_count_resolution', request.id);
    state.stock.at(-1)!.recordedAt = at;
    if (next) {
      v4Move({ ...ctx, at: cutoff(next) }, article, -delta, 'supply_count_resolution_offset', request.id);
      state.stock.at(-1)!.recordedAt = at;
    }
    const expectedIsAffected = (at: string) => at > countedAt && (!next || at < cutoff(next));
    const pendingIds = new Set(
      state.requests
        .filter((item) => item.type === 'difference' && item.status === 'pending' && !item.supplySurplus)
        .map((item) => item.referenceId),
    );
    const previous = approvedSupplyCounts(state);
    for (const pending of state.counts) {
      if (
        !pendingIds.has(pending.id) ||
        !expectedIsAffected(cutoff(pending)) ||
        !Object.hasOwn(pending.items, article)
      )
        continue;
      const expected =
        pending.expectedItems?.[article] ?? pending.items[article] - (pending.differences?.[article] ?? 0);
      (pending.expectedItems ??= {})[article] = expected + delta;
      if (pending.auditBookItems)
        pending.auditBookItems[article] = (pending.auditBookItems[article] ?? expected) + delta;
      pending.stockEventIds = [...new Set([...(pending.stockEventIds ?? []), command.id])];
      recordSupplyObservation(
        pending,
        article,
        pending.items[article],
        previous.filter((item) => cutoff(item) < cutoff(pending)),
      );
    }
    const active = state.settings[0].auditRequest;
    if (
      active?.cutoffAt &&
      expectedIsAffected(active.cutoffAt) &&
      Object.hasOwn(active.expectedItems ?? {}, article)
    ) {
      active.expectedItems![article] += delta;
      if (active.auditBookItems)
        active.auditBookItems[article] = (active.auditBookItems[article] ?? 0) + delta;
      active.stockEventIds = [...new Set([...(active.stockEventIds ?? []), command.id])];
    }
  }
  return { referenceId: request.id, message: 'Excedente de insumo revisado.' };
}
