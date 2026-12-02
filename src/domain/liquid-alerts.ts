import { effectiveOpeningMovements } from './opening-void.ts';
import { operatingDay } from './operating-day.ts';
import { liquidPerformanceReport, liquidIntervals } from './performance-report.ts';
import { businessDay, periodStart } from './business-date.ts';
import { stockBalances, eventId } from './engine.ts';
import type { Actor, Command, Request, State } from './types.ts';

export type LiquidAlertKind = 'unregistered_bag' | 'impossible_content' | 'early_bag' | 'unexplained_week';

export function liquidAlertOpeningIds(state: State, request: Request) {
  const alert = request.liquidAlert;
  if (!alert) return [];
  if (alert.openingIds?.length) return alert.openingIds;
  return state.bags
    .filter((b) => {
      if (b.flavorId !== alert.flavorId || b.source === 'count') return false;
      const event =
        b.openingEffect?.eventId ??
        state.stock.find((m) => m.referenceId === b.id && m.reason === 'open_bag')?.eventId;
      return event
        ? eventId({ id: event }, `liquid-alert:${alert.cycleId}:${alert.flavorId}:${alert.kind}`) ===
            request.id
        : b.openedAt === request.at;
    })
    .map((b) => b.id);
}

type LiquidAlertContext = {
  state: State;
  before: State;
  command: Command;
  actor: Actor;
  at: string;
};

const OUNCES_PER_LITER = 33.8140227;

function cycleId(state: State) {
  const activatedAt = state.settings[0].v5?.activatedAt;
  if (!activatedAt) return undefined;
  const from = Date.parse(activatedAt);
  return (
    state.counts
      .filter(
        (count) =>
          !!count.global &&
          Date.parse(count.cutoffAt ?? count.at) >= from &&
          state.requests.some((r) => r.referenceId === count.id && r.status === 'approved' && !r.liquidAlert),
      )
      .sort((a, b) => Date.parse(a.cutoffAt ?? a.at) - Date.parse(b.cutoffAt ?? b.at))
      .at(-1)?.id ?? 'activation'
  );
}

function machineLimits(state: State, flavorId: string) {
  const configured = state.settings[0].v5?.machines?.filter((machine) => machine.flavorId === flavorId) ?? [];
  const machines = configured.length ? configured : [{ liters: 12, minLiters: 1.5, maxLiters: 6 }];
  return {
    minimum:
      machines.reduce((sum, machine) => sum + (machine.minLiters ?? machine.liters / 8), 0) *
      OUNCES_PER_LITER,
    maximum:
      machines.reduce((sum, machine) => sum + (machine.maxLiters ?? machine.liters / 2), 0) *
      OUNCES_PER_LITER,
  };
}

function rounded(value: number) {
  return Math.round(value * 100) / 100;
}

function alertText(
  kind: LiquidAlertKind,
  flavor: string,
  estimated: number,
  bagOunces: number,
  minimum: number,
) {
  if (kind === 'unregistered_bag')
    return `${flavor}: se vendió más líquido del que había. ¿Se echó una bolsa sin registrar?`;
  if (kind === 'impossible_content')
    return `${flavor}: según la app hay ${(estimated / bagOunces).toLocaleString('es-CO', { maximumFractionDigits: 2 })} bolsas de líquido entre el tanque y la bolsa abierta, y eso no cabe. Revisar: apertura registrada de más, ventas sin registrar o líquido botado.`;
  return `${flavor}: al abrir una bolsa marcada 'Debajo del mínimo', según las ventas debían quedar unas ${Math.round(estimated)} oz. Unas ${Math.round(estimated - minimum / 2)} oz salieron sin venta registrada (derrame, degustación, porción grande u otra causa).`;
}

function alreadyExists(state: State, flavorId: string, kind: LiquidAlertKind, cycle: string) {
  return state.requests.some(
    (request) =>
      request.liquidAlert?.flavorId === flavorId &&
      request.liquidAlert.kind === kind &&
      !request.liquidAlert.voidResolved &&
      request.liquidAlert.cycleId === cycle,
  );
}

function addAlert(
  ctx: LiquidAlertContext,
  flavorId: string,
  flavorName: string,
  kind: LiquidAlertKind,
  cycle: string,
  estimated: number,
  sourceIds?: string[],
) {
  if (alreadyExists(ctx.state, flavorId, kind, cycle)) return;
  const suffix = `${cycle}:${flavorId}:${kind}`;
  const requestId = eventId(ctx.command, 'liquid-alert:' + suffix);
  const cycleCount = ctx.state.counts.find((c) => c.id === cycle);
  const since = cycleCount?.cutoffAt ?? cycleCount?.at ?? ctx.state.settings[0].v5?.activatedAt ?? '';
  const possible = ctx.state.bags.filter(
    (b) => b.flavorId === flavorId && !b.voidedAt && b.source !== 'count' && b.openedAt >= since,
  );
  const added = possible.filter((b) => !ctx.before.bags.some((old) => old.id === b.id));
  const sources = added.length
    ? added
    : possible.sort((a, b) => a.openedAt.localeCompare(b.openedAt)).slice(-1);
  const text = alertText(
    kind,
    flavorName,
    estimated,
    ctx.state.settings[0].bagOunces,
    machineLimits(ctx.state, flavorId).minimum,
  );
  ctx.state.requests.push({
    id: requestId,
    type: 'difference',
    by: 'system',
    at: ctx.at,
    status: 'pending',
    referenceId: flavorId,
    notes: text,
    liquidAlert: {
      openingIds: sourceIds ?? sources.map((b) => b.id),
      flavorId,
      kind,
      cycleId: cycle,
      estimatedOunces: rounded(estimated),
    },
  });
  ctx.state.notifications.push({
    id: eventId(ctx.command, 'liquid-alert-notice:' + suffix),
    channel: 'mermas',
    type: 'liquid_alert',
    text,
    referenceId: requestId,
    at: ctx.at,
    status: 'pending',
    attempts: 0,
  });
}

function closePreviousCycle(ctx: LiquidAlertContext, cycle: string) {
  for (const request of ctx.state.requests) {
    const alert = request.liquidAlert;
    if (!alert || request.status !== 'pending' || alert.cycleId === cycle) continue;
    request.status = 'approved';
    request.reviewedBy = ctx.actor.id;
    request.reviewedAt = ctx.at;
    request.resolutionNotes = 'Resuelto automáticamente por el siguiente arqueo.';
    alert.resolvedAt = ctx.at;
    alert.resolvedBy = ctx.actor.id;
  }
}

export function resolveLiquidAlert(ctx: {
  state: State;
  actor: Actor;
  at: string;
  requestId: string;
  notes: string;
}) {
  const request = ctx.state.requests.find((item) => item.id === ctx.requestId && item.liquidAlert);
  if (!request?.liquidAlert) throw new Error('Aviso de líquido no disponible.');
  if (request.status !== 'pending') throw new Error('Este aviso de líquido ya fue resuelto.');
  if (ctx.actor.role !== 'admin') throw new Error('Solo un administrador puede resolver el aviso.');
  request.status = 'approved';
  request.reviewedBy = ctx.actor.id;
  request.reviewedAt = ctx.at;
  request.resolutionNotes = ctx.notes;
  request.liquidAlert.resolvedAt = ctx.at;
  request.liquidAlert.resolvedBy = ctx.actor.id;
}

export function processLiquidAlerts(ctx: LiquidAlertContext) {
  closeVoidedOpeningAlerts(ctx);
  const cycle = cycleId(ctx.state);
  if (!cycle || !ctx.state.settings[0].v5?.activatedAt) return;
  const beforeCycle = cycleId(ctx.before);
  if (beforeCycle && beforeCycle !== cycle) closePreviousCycle(ctx, cycle);
  // The reference count activates the feature but is not operational data to alert on.
  if (!ctx.before.settings[0].v5?.activatedAt) return;

  const config = ctx.state.settings[0].v5;
  const tolerance = config.liquidAlertToleranceOunces ?? 40;
  const halfBag = config.liquidAlertHalfBagOunces ?? ctx.state.settings[0].bagOunces / 2;
  const balances = stockBalances(ctx.state);
  const addedBags = ctx.state.bags.filter((bag) => !ctx.before.bags.some((old) => old.id === bag.id));

  for (const flavor of ctx.state.flavors.filter((item) => item.active)) {
    const article = `liquid:${flavor.id}`;
    const estimated = balances[article] ?? 0;
    const limits = machineLimits(ctx.state, flavor.id);
    if (estimated < -tolerance) addAlert(ctx, flavor.id, flavor.name, 'unregistered_bag', cycle, estimated);
    if (estimated > limits.maximum + ctx.state.settings[0].bagOunces + tolerance)
      addAlert(ctx, flavor.id, flavor.name, 'impossible_content', cycle, estimated);
  }

  const correctedFlavors = new Set(
    ctx.state.bags
      .filter((b) => b.voidedAt && !ctx.before.bags.find((old) => old.id === b.id)?.voidedAt)
      .map((b) => b.flavorId),
  );
  const candidates = correctedFlavors.size
    ? ctx.state.bags.filter(
        (b) =>
          !b.voidedAt &&
          correctedFlavors.has(b.flavorId) &&
          b.openedAt >= (ctx.state.counts.find((c) => c.id === cycle)?.at ?? config.activatedAt!),
      )
    : addedBags;
  for (const bag of candidates) {
    if (bag.source === 'count' || bag.levelBefore !== 'below_minimum') continue;
    const flavor = ctx.state.flavors.find((item) => item.id === bag.flavorId);
    if (!flavor) continue;
    const beforeEstimated = correctedFlavors.has(flavor.id)
      ? (stockBalances({ ...ctx.state, stock: effectiveOpeningMovements(ctx.state) }, bag.openedAt)[
          `liquid:${flavor.id}`
        ] ?? 0) - bag.ounces
      : (stockBalances(ctx.before)[`liquid:${flavor.id}`] ?? 0);
    const minimum = machineLimits(ctx.before, flavor.id).minimum;
    if (beforeEstimated > minimum + halfBag)
      addAlert(ctx, flavor.id, flavor.name, 'early_bag', cycle, beforeEstimated, [bag.id]);
  }
  const thresholds = config.unexplainedThresholds;
  if (
    thresholds &&
    Object.keys(thresholds).length &&
    Date.parse(ctx.at) - Date.parse(config.activatedAt!) >= 28 * 86400000
  ) {
    const day = operatingDay(
      ctx.state.settings[0],
      new Date(Date.parse(ctx.at) - 7 * 86400000).toISOString(),
    );
    const week = periodStart(day, 'week');
    const all = liquidIntervals(ctx.state);
    for (const row of liquidPerformanceReport(ctx.state, day, 'week')) {
      const threshold = thresholds[row.flavorId],
        history = all.filter((i) => i.flavorId === row.flavorId);
      if (
        threshold === undefined ||
        row.perBag === null ||
        row.perBag <= threshold ||
        !history.length ||
        Date.parse(history.at(-1)!.to) - Date.parse(history[0].from) < 28 * 86400000
      )
        continue;
      const cycle = 'week:' + week;
      if (alreadyExists(ctx.state, row.flavorId, 'unexplained_week', cycle)) continue;
      const requestId = eventId(ctx.command, 'weekly-loss:' + row.flavorId + ':' + week);
      const text = `${row.name}: la semana de ${week} tuvo ${row.perBag.toFixed(2)} oz por bolsa sin explicación (umbral ${threshold} oz por bolsa).`;
      ctx.state.requests.push({
        id: requestId,
        type: 'difference',
        by: 'system',
        at: ctx.at,
        status: 'pending',
        referenceId: row.flavorId,
        notes: text,
        liquidAlert: {
          kind: 'unexplained_week',
          flavorId: row.flavorId,
          cycleId: cycle,
          estimatedOunces: row.unexplained,
        },
      });
      ctx.state.notifications.push({
        id: eventId(ctx.command, 'weekly-loss-notice:' + requestId),
        channel: 'mermas',
        type: 'liquid_alert',
        text,
        referenceId: requestId,
        at: ctx.at,
        status: 'pending',
        attempts: 0,
      });
    }
  }
}

function closeVoidedOpeningAlerts(ctx: LiquidAlertContext) {
  const voided = ctx.state.bags.filter(
    (b) => b.voidedAt && !ctx.before.bags.find((old) => old.id === b.id)?.voidedAt && !b.candyLot,
  );
  if (!voided.length) return;
  for (const request of ctx.state.requests) {
    const alert = request.liquidAlert;
    if (!alert || request.status !== 'pending' || !['early_bag', 'impossible_content'].includes(alert.kind))
      continue;
    // Legacy notices have the same recorded instant and flavor as their triggering opening.
    const sources = liquidAlertOpeningIds(ctx.state, request);
    if (!voided.some((b) => sources.includes(b.id))) continue;
    const allVoided = sources.every((id) => ctx.state.bags.some((b) => b.id === id && b.voidedAt));
    if (alert.kind === 'early_bag' && !allVoided) continue;
    if (alert.kind === 'impossible_content') {
      const estimate =
        stockBalances({ ...ctx.state, stock: effectiveOpeningMovements(ctx.state) }, request.at)[
          'liquid:' + alert.flavorId
        ] ?? 0;
      if (
        estimate >
        machineLimits(ctx.state, alert.flavorId).maximum +
          ctx.state.settings[0].bagOunces +
          (ctx.state.settings[0].v5?.liquidAlertToleranceOunces ?? 40)
      )
        continue;
    }
    request.status = 'approved';
    request.reviewedBy = ctx.actor.id;
    request.reviewedAt = ctx.at;
    request.resolutionNotes = 'Se anuló la apertura que lo causó';
    alert.openingIds = sources;
    alert.voidResolved = true;
    alert.resolvedAt = ctx.at;
    alert.resolvedBy = ctx.actor.id;
    for (const notice of ctx.state.notifications.filter((n) => n.referenceId === request.id))
      notice.resolved = { by: ctx.actor.name, at: ctx.at, outcome: request.resolutionNotes };
  }
}
