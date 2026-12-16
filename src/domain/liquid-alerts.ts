import { countsOutsideRejectedShifts } from './effective-counts.ts';
import { effectiveOpeningMovements } from './opening-void.ts';
import { operatingDay } from './operating-day.ts';
import { liquidPerformanceReport, liquidIntervals } from './performance-report.ts';
import { businessDay, periodStart } from './business-date.ts';
import { assert, stockBalances, eventId, quantity } from './engine.ts';
import { captureTankReadings, netBagOunces, openBagFractions } from './v5-inventory.ts';
import { v4Move, type V4Context } from './v4-runtime.ts';
import type { TankReading } from './tank-levels.ts';
import type { Actor, Command, Count, Request, State } from './types.ts';

export type LiquidAlertKind = 'unregistered_bag' | 'impossible_content' | 'early_bag' | 'unexplained_week';

export type LiquidAlertReading = {
  tanks: TankReading[];
  measuredAt: string;
  morningCountId?: string;
  bagOunces: number;
  bagLevel: number;
  ounces: number;
  uncertaintyOunces: number;
  expectedOunces: number;
  differenceOunces: number;
  adjustmentOunces: number;
  sealedExpected?: number;
  sealedCounted?: number;
  openedBagIds?: string[];
};

export function morningReadingForAlert(state: State, request: Request, until?: string) {
  const flavorId = request.liquidAlert?.flavorId;
  if (!flavorId) return undefined;
  return countsOutsideRejectedShifts(state)
    .filter(
      (count) =>
        !count.revisesId &&
        (count.cutoffAt ?? count.at) > request.at &&
        (!until || (count.cutoffAt ?? count.at) <= until) &&
        count.morningReadings?.tanks.some((reading) => reading.flavorId === flavorId),
    )
    .sort((a, b) => (a.cutoffAt ?? a.at).localeCompare(b.cutoffAt ?? b.at))
    .at(-1);
}

export function readingForLiquidAlert(
  state: State,
  request: Request,
  measuredAt: string,
  input?: unknown,
  morning?: Count,
) {
  const flavorId = request.liquidAlert?.flavorId;
  if (!flavorId) return undefined;
  const data = morning ? morning.morningReadings : captureTankReadings(state, input, flavorId);
  const tanks = data?.tanks.filter((reading) => reading.flavorId === flavorId) ?? [];
  const bagLevel = data?.openBagLevels[flavorId];
  const bagOunces = data?.openBagOunces?.[flavorId];
  if (!tanks.length || bagLevel === undefined || bagOunces === undefined) return undefined;
  const zone = openBagFractions.indexOf(bagLevel);
  const bagUncertainty = zone <= 0 ? 0 : (openBagFractions[zone] - openBagFractions[zone - 1]) / 2;
  const ounces = rounded(tanks.reduce((sum, reading) => sum + reading.ounces, bagOunces));
  // Arreglo 1: lo esperado es lo que la app creía a la hora de la lectura, no a la hora de revisarla.
  // Con la lectura de la mañana revisada más tarde, lo vendido después no entra en la diferencia.
  const readAt = morning ? (morning.cutoffAt ?? morning.at) : measuredAt;
  const expectedOunces = stockBalances(state, readAt)['liquid:' + flavorId] ?? 0;
  const differenceOunces = ounces - expectedOunces;
  return {
    tanks,
    measuredAt: readAt,
    morningCountId: morning?.id,
    bagLevel,
    bagOunces,
    ounces,
    expectedOunces,
    differenceOunces,
    uncertaintyOunces: rounded(
      tanks.reduce(
        (sum, reading) => sum + reading.uncertaintyOunces,
        bagUncertainty * state.settings[0].bagOunces,
      ),
    ),
    needsSealedCount: differenceOunces > (state.settings[0].v5?.liquidAlertSealedCountOunces ?? 150),
  };
}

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

// Movimientos que dejan un artículo en lo que se contó: arqueo, arqueo global, lectura y conteos de turno.
const RECONCILED_BY_COUNT = new Set([
  'audit_adjustment',
  'global_adjustment',
  'liquid_reading_adjustment',
  'closing_adjustment',
  'approved_employee_count',
  'admin_count',
  'v4_employee_count',
]);

export function resolveLiquidAlertWithReading(ctx: V4Context) {
  const { state, actor, command, at } = ctx;
  const p = command.payload;
  const request = state.requests.find((item) => item.id === p.requestId);
  const alert = request?.liquidAlert;
  assert(actor.role === 'admin', 'Solo un administrador puede resolver el aviso.', 'FORBIDDEN');
  assert(
    request?.status === 'pending' && alert?.kind === 'unregistered_bag',
    'Aviso de líquido no disponible.',
  );
  const morning = p.morningCountId ? morningReadingForAlert(state, request, at) : undefined;
  assert(
    !p.morningCountId || morning?.id === p.morningCountId,
    'La lectura de la mañana cambió. Vuelve a revisar.',
  );
  const result = readingForLiquidAlert(state, request, at, p.reading, morning);
  assert(result, 'Completa los niveles de los tanques y el resto de la bolsa.');
  const { needsSealedCount, ...measurement } = result;
  const flavorId = alert.flavorId;
  const liquid = 'liquid:' + flavorId;
  const sealed = 'sealed_bag:' + flavorId;
  // Si después de la lectura otro conteo ya concilió este sabor, ese conteo manda: la lectura queda
  // como dato y no se mueve nada que el conteo dejó cuadrado.
  const reconciledAfter = (article: string, since: string) =>
    state.stock.some(
      (move) => move.article === article && move.at > since && RECONCILED_BY_COUNT.has(move.reason),
    );
  const remeasured = reconciledAfter(liquid, measurement.measuredAt);
  const openingIds: string[] = [];
  let missingLeft = 0;
  let sealedCounted: number | undefined;
  let sealedExpected: number | undefined;
  if (needsSealedCount) {
    sealedCounted = quantity(p.sealedCount, 'Bolsas selladas', 1000000, true);
    assert(Number.isInteger(sealedCounted), 'Cuenta las bolsas selladas completas.');
    sealedExpected = stockBalances(state)[sealed] ?? 0;
    const missing = sealedExpected - sealedCounted;
    if (missing > 0) {
      assert(
        Number.isInteger(missing) && missing <= 1000,
        'Revisa el conteo de bolsas selladas en un arqueo.',
      );
      const stamp = Date.parse(typeof p.openedAt === 'string' && p.openedAt ? p.openedAt : request.at);
      assert(
        Number.isFinite(stamp) && stamp <= Date.parse(measurement.measuredAt),
        'Indica la hora en que se abrió la bolsa.',
      );
      const openedAt = new Date(stamp).toISOString();
      const shift = state.shifts.find(
        (item) =>
          item.openedAt &&
          item.openedAt <= openedAt &&
          (!item.closedAt || openedAt <= item.closedAt) &&
          !item.closingArchive,
      );
      assert(
        shift && openedAt > (state.settings[0].rehearsalBaseline?.at ?? ''),
        'La hora de la apertura debe pertenecer a un turno posterior al último arqueo.',
      );
      // Revisión del PR #50: una apertura con hora anterior a un conteo posterior del líquido o de las
      // bolsas lo descuadraría. En ese caso las bolsas que faltan quedan para el siguiente arqueo.
      if (remeasured || reconciledAfter(sealed, openedAt)) missingLeft = missing;
      const ounces = netBagOunces(state);
      const movementContext = { ...ctx, at: openedAt };
      for (let index = 0; index < missing - missingLeft; index++) {
        const id = eventId(command, 'liquid-alert-opening:' + index);
        openingIds.push(id);
        state.bags.push({
          id,
          flavorId,
          source: 'count',
          ounces,
          openedAt,
          by: actor.id,
          shiftId: shift.id,
          levelBefore: 'unknown',
        });
        v4Move(movementContext, sealed, -1, 'open_bag', id);
        v4Move(movementContext, liquid, ounces, 'open_bag', id);
      }
    }
  }
  // Arreglo 1: se ajusta solo la diferencia a la hora de la lectura. Antes se comparaba con el saldo
  // al aprobar y se borraba lo vendido entre la lectura y la aprobación.
  // Si después de la lectura otra medición ya ajustó este sabor, no se ajusta (ver remeasured arriba).
  const adjustmentOunces = remeasured
    ? 0
    : measurement.ounces - (stockBalances(state, measurement.measuredAt)[liquid] ?? 0);
  if (!remeasured) v4Move(ctx, liquid, adjustmentOunces, 'liquid_reading_adjustment', request.id);
  alert.reading = {
    ...measurement,
    adjustmentOunces,
    ...(needsSealedCount && { sealedCounted, sealedExpected, openedBagIds: openingIds }),
  };
  const hasSurplus =
    sealedCounted !== undefined && sealedExpected !== undefined && sealedCounted > sealedExpected;
  const notes = [
    'Resuelto con lectura',
    ...(remeasured ? ['Sin ajuste: una medición posterior ya ajustó este sabor'] : []),
    ...(missingLeft === 1 ? ['Falta 1 bolsa sellada: revisar en el siguiente arqueo'] : []),
    ...(missingLeft > 1 ? [`Faltan ${missingLeft} bolsas selladas: revisar en el siguiente arqueo`] : []),
    ...(hasSurplus ? ['Revisar sobrante de bolsas en el siguiente arqueo'] : []),
  ].join(' · ');
  resolveLiquidAlert({ state, actor, at, requestId: request.id, notes });
  for (const notice of state.notifications.filter((item) => item.referenceId === request.id))
    notice.resolved = { by: actor.name, at, outcome: 'Resuelto con lectura', eventId: command.id };
  return { referenceId: request.id, message: 'Lectura aplicada al inventario.' };
}

// E1-05: "Falta líquido al abrir bolsa" (early_bag) ya no se crea. Suponía que la bolsa nueva se
// abre con el tanque casi vacío; en la práctica se abre con unos 3 L y parte de cada bolsa queda
// guardada para rellenar, así que saltaba casi siempre. El cálculo se conserva para cuando se rehaga
// el análisis de líquidos. Los avisos viejos quedan como están y se siguen cerrando con anulaciones.
const EARLY_BAG_ALERTS = false;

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
  const candidates = !EARLY_BAG_ALERTS
    ? []
    : correctedFlavors.size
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
