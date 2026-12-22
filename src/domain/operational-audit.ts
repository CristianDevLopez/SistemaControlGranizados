import { hasPermission, isShiftCashier, shiftBlocksSales } from './access.ts';
import { businessDay } from './business-date.ts';
import {
  approvedInventoryUpdatesSince,
  articles,
  assert,
  cashExpected,
  countHasDifferences,
  eventId,
  money,
  openingExpectedCash,
  physicalArticles,
  quantity,
  stockBalances,
} from './engine.ts';
import { countExpectedAfterVoids } from './opening-void.ts';
import { globalAuditReviewedCount, prepareGlobalAuditReview } from './global-audit-review.ts';
import { purchaseAdjustedCount } from './expense-correction.ts';
import { paymentMethod } from './payment-methods.ts';
import { legacyTankReading, tankReading } from './tank-levels.ts';
import type {
  Actor,
  AuditMoment,
  AuditRequest,
  AuditScope,
  AuditSelection,
  Command,
  Count,
  Shift,
  State,
} from './types.ts';
import {
  globalArticles,
  machineFractions,
  machines,
  machineVolumeOunces,
  openBagFractions,
  reconcileSealedBags,
  inventoryReferenceInSettings,
  retiredArticleIds,
  withoutRetiredArticles,
} from './v5-inventory.ts';
import { v4Move, v4Note, type V4Context } from './v4-runtime.ts';
import { isConsumableSupply } from './supplies.ts';
import { recordSupplyObservations, supplyAuditAdjustment } from './supply-consumption.ts';

export const auditScopeLabels: Record<AuditScope, string> = {
  default: 'Predeterminado',
  global: 'Global',
  custom: 'Personalizado',
};
export const auditMomentLabels: Record<AuditMoment, string> = {
  without_shift: 'Ahora sin turno',
  in_shift: 'Ahora en turno',
  surprise: 'Sorpresa',
  next_closing: 'Próximo cierre',
  next_opening: 'Próxima apertura',
};

export function defaultAuditArticles(state: State) {
  return articles(state).filter(({ id }) => /^(sealed_bag:|package:|cup:|nevera$|coronita$)/.test(id));
}

export function customAuditArticles(state: State) {
  return withoutRetiredArticles(state, [
    ...new Map(
      [
        ...physicalArticles(state),
        ...globalArticles(state).filter(
          ({ id }) => id.startsWith('candy_pack:') || isConsumableSupply(state, id),
        ),
        { id: 'tank:all', name: 'Niveles de tanques · Todos los sabores', unit: 'oz' },
        ...state.flavors
          .filter((flavor) => flavor.active)
          .map((flavor) => ({
            id: 'tank:' + flavor.id,
            name: 'Niveles de tanques · ' + flavor.name,
            unit: 'oz',
          })),
      ].map((article) => [article.id, article]),
    ).values(),
  ]);
}

export function operationalAuditSelection(
  state: State,
  scope: AuditScope,
  cash: unknown,
  items: unknown,
): AuditSelection {
  const defaults = defaultAuditArticles(state).map(({ id }) => id);
  if (scope === 'default') return { cash: true, items: defaults, payments: [] };
  if (scope === 'global')
    return {
      cash: true,
      items: [
        ...defaults,
        ...globalArticles(state)
          .filter(({ id }) => id.startsWith('candy_pack:') || isConsumableSupply(state, id))
          .map(({ id }) => id),
      ],
      payments: [],
    };
  const allowed = new Set(customAuditArticles(state).map(({ id }) => id));
  assert(typeof cash === 'boolean', 'Selección de efectivo inválida.');
  assert(
    Array.isArray(items) && items.every((id) => allowed.has(id)) && new Set(items).size === items.length,
    'Selecciona artículos válidos y sin repetir.',
  );
  assert(cash || items.length, 'Selecciona al menos un artículo o el efectivo.');
  return { cash, items, payments: [] };
}

export function auditCanCount(actor: Actor, request: AuditRequest, shift?: Shift) {
  return request.moment === 'without_shift' || request.moment === 'in_shift'
    ? actor.role === 'admin' ||
        (request.moment === 'in_shift' && hasPermission(actor, 'shifts') && isShiftCashier(actor, shift))
    : hasPermission(actor, 'shifts') && isShiftCashier(actor, shift);
}

// E1-03: solo se bloquea a quien contó en ese arqueo. Quien lo programó puede revisarlo si no contó.
export function auditCanReview(state: State, actorId: string, count: Count) {
  return actorId !== count.by && !state.counts.some((c) => c.auditId === count.auditId && c.by === actorId);
}

function cashBetweenShifts(state: State, prior?: Shift, reference?: Count) {
  const base = openingExpectedCash(state) ?? 0;
  if (!prior || !reference) return base;
  const cutoff = reference.cutoffAt ?? reference.at;
  const paymentDelta = state.payments
    .filter(
      (payment) => payment.shiftId === prior.id && payment.at > cutoff && paymentMethod(payment) === 'cash',
    )
    .reduce((sum, payment) => sum + payment.amount, 0);
  const expenseDelta = state.expenses
    .filter(
      (expense) =>
        expense.shiftId === prior.id &&
        expense.source === 'cash' &&
        expense.status === 'approved' &&
        (expense.cashAt ?? expense.at) > cutoff,
    )
    .reduce((sum, expense) => sum + expense.amount, 0);
  const incoming = state.transfers
    .filter(
      (transfer) =>
        transfer.to === `cash:${prior.id}` &&
        transfer.status === 'confirmed' &&
        (transfer.confirmedAt ?? '') > cutoff,
    )
    .reduce((sum, transfer) => sum + transfer.amount, 0);
  return base + paymentDelta - expenseDelta + incoming;
}

export function startOperationalAudit(
  state: State,
  command: Command,
  receivedAt: string,
  plan: AuditSelection & { scope: AuditScope; by: string; bookedAt: string; scheduleId?: string },
  moment: AuditMoment,
  shift?: Shift,
) {
  const settings = state.settings[0];
  assert(!settings.auditId, 'Ya existe un arqueo en curso.');
  // Una selección guardada antes de retirar un artículo (dulce sin uso o insumo repetido, sin saldo) no obliga a contarlo.
  const retired = retiredArticleIds(state, plan.items);
  if (retired.size) plan = { ...plan, items: plan.items.filter((id) => !retired.has(id)) };
  const prior =
    !shift || moment === 'next_opening'
      ? state.shifts
          .filter((s) => s.status === 'closed' && s.closingCountId)
          .sort((a, b) => (b.closedAt ?? b.requestedAt).localeCompare(a.closedAt ?? a.requestedAt))[0]
      : undefined;
  const referenceId =
    shift?.openingCountId ??
    prior?.closingReview?.countId ??
    prior?.closingCountId ??
    (!shift ? settings.lastCountId : undefined);
  const reference = state.counts.find((count) => count.id === referenceId);
  const balance = stockBalances(state);
  const expectedItems = { ...balance };
  const included = new Set(reference?.stockEventIds);
  const recorded = new Map(state.audit.map((event) => [event.eventId, event.receivedAt]));
  if (reference && (reference.cutoffAt ?? reference.at) >= (settings.rehearsalBaseline?.at ?? '')) {
    const referenceAt = reference.cutoffAt ?? reference.at;
    const adjusted = new Set(
      state.stock
        .filter(
          (movement) =>
            (movement.referenceId === reference.id || movement.referenceId === reference.revisesId) &&
            ['audit_adjustment', 'inventory_correction'].includes(movement.reason),
        )
        .map((movement) => movement.article),
    );
    for (const [key, value] of Object.entries(reference.items))
      if (!adjusted.has(key)) expectedItems[key] = value;
    for (const movement of state.stock) {
      if (!Object.hasOwn(reference.items, movement.article) || adjusted.has(movement.article)) continue;
      if (included.has(movement.eventId)) continue;
      const recordedAt = movement.recordedAt ?? recorded.get(movement.eventId) ?? movement.at;
      if (
        movement.at > referenceAt ||
        recordedAt > (reference.receivedAt ?? referenceAt) ||
        (movement.at === referenceAt && reference.stockEventIds)
      )
        expectedItems[movement.article] += movement.quantity;
    }
  }
  const id = eventId(command, 'audit-cut');
  const cutoffAt = receivedAt;
  const catalog = new Map(articles(state).map((article) => [article.id, article]));
  const allTanks = plan.scope === 'global' || plan.items.includes('tank:all');
  const tankFlavors = new Set(
    state.flavors
      .filter((flavor) => flavor.active && (allTanks || plan.items.includes('tank:' + flavor.id)))
      .map((flavor) => flavor.id),
  );
  const tanks = tankFlavors.size
    ? machines(state).filter((tank) => tankFlavors.has(tank.flavorId))
    : undefined;
  const openBags = tankFlavors.size
    ? state.flavors.filter((flavor) => tankFlavors.has(flavor.id)).map(({ id, name }) => ({ id, name }))
    : undefined;
  const withOpeningCups =
    moment === 'next_opening' && plan.scope === 'custom' && plan.items.some((key) => key.startsWith('tank:'));
  const countItems = [
    ...new Set([
      ...plan.items.filter((key) => !key.startsWith('tank:')),
      ...(withOpeningCups
        ? defaultAuditArticles(state)
            .map(({ id }) => id)
            .filter((id) => id.startsWith('cup:') || id.startsWith('package:'))
        : []),
    ]),
  ];
  const keys = [
    ...countItems,
    ...(tanks ?? []).map((tank) => 'liquid:' + tank.flavorId),
    ...(openBags ?? []).map((flavor) => 'liquid:' + flavor.id),
  ];
  // Los saldos a granel se conservan para elegir este global como referencia.
  if (plan.scope === 'global') keys.push(...Object.keys(balance));
  settings.auditId = id;
  settings.auditRequest = {
    ...plan,
    items: [...new Set([...plan.items, ...countItems])],
    id,
    moment,
    shiftId: shift?.id,
    at: command.at,
    cutoffAt,
    opening: moment === 'next_opening' || undefined,
    referenceCountId: reference?.id,
    expectedCash: plan.cash
      ? shift
        ? cashExpected(state, shift.id)
        : cashBetweenShifts(state, prior, reference)
      : undefined,
    expectedItems: Object.fromEntries(keys.map((key) => [key, expectedItems[key] ?? 0])),
    auditBookItems: Object.fromEntries(keys.map((key) => [key, balance[key] ?? 0])),
    stockEventIds: [
      ...new Set(
        state.stock
          .filter(
            (move) => move.at >= cutoffAt || (move.recordedAt ?? recorded.get(move.eventId)) === cutoffAt,
          )
          .map((move) => move.eventId),
      ),
    ],
    openingVoidEventIds: [
      ...new Set(state.stock.filter((move) => move.openingId).map((move) => move.eventId)),
    ],
    countFields: countItems.map((key) => catalog.get(key) ?? { id: key, name: key, unit: 'unidades' }),
    tanks,
    openBags,
    bagOunces: openBags && settings.bagOunces,
  };
  return id;
}

export function submitOperationalAudit(ctx: V4Context) {
  const { state, command, actor, at } = ctx;
  const p = command.payload as {
    auditId?: string;
    shiftId?: string;
    attempt?: number;
    items?: Record<string, unknown>;
    machineZones?: Record<string, unknown>;
    machineLevels?: Record<string, number>;
    openBagLevels?: Record<string, number>;
    cash?: unknown;
    checklist?: Record<number, boolean>;
    notes?: unknown;
  };
  const settings = state.settings[0];
  const audit = settings.auditRequest;
  assert(
    audit?.scope && audit.id === p.auditId && audit.shiftId === p.shiftId,
    'El arqueo cambió. Actualiza antes de contar.',
  );
  const shift = state.shifts.find((s) => s.id === audit.shiftId && s.status === 'open');
  const initialOpening = audit.opening && !shift?.openingCountId;
  assert(actor.online, 'Conéctate para enviar el arqueo.', 'ONLINE_REQUIRED');
  assert(
    (!audit.shiftId || shift) && auditCanCount(actor, audit, shift),
    'Este arqueo corresponde al responsable del conteo.',
    'FORBIDDEN',
  );
  const attempt = audit.attempts?.length ? 2 : 1;
  assert(attempt === p.attempt, 'El conteo cambió. Actualiza el arqueo.');
  const items: Record<string, number> = {};
  for (const { id, name } of audit.countFields ?? []) {
    items[id] = quantity(p.items?.[id], name, 1_000_000, true);
    assert(Number.isInteger(items[id]), 'Los conteos físicos deben ser enteros.');
  }
  const machineLevels: Record<string, number> = {};
  const machineCapacities: Record<string, number> = {};
  const openBagLevels: Record<string, number> = {};
  const tankReadings = [];
  for (const tank of audit.tanks ?? []) {
    const reading = tankReading(tank, p.machineZones?.[tank.id]);
    const fraction = reading ? reading.liters / tank.liters : p.machineLevels?.[tank.id];
    assert(
      fraction !== undefined && (reading || (!tank.marks?.length && machineFractions.includes(fraction))),
      'Selecciona el nivel de ' + tank.name,
    );
    tankReadings.push(reading ?? legacyTankReading(tank, fraction));
    machineLevels[tank.id] = fraction;
    machineCapacities[tank.id] = tank.liters;
    const key = 'liquid:' + tank.flavorId;
    items[key] = (items[key] ?? 0) + (reading?.ounces ?? machineVolumeOunces(tank, fraction));
  }
  for (const flavor of audit.openBags ?? []) {
    const fraction = p.openBagLevels?.[flavor.id];
    assert(
      fraction !== undefined && openBagFractions.includes(fraction),
      'Selecciona el resto de bolsa de ' + flavor.name,
    );
    openBagLevels[flavor.id] = fraction;
    const key = 'liquid:' + flavor.id;
    items[key] = (items[key] ?? 0) + Math.round(audit.bagOunces! * fraction * 100) / 100;
  }
  const tasks = audit.opening ? (settings.openingChecklist ?? []) : [];
  const checklist = tasks.map((task, index) => ({ task, done: p.checklist?.[index] === true }));
  assert(
    checklist.every(({ done }) => done),
    'Completa el checklist antes de presentar el conteo.',
  );
  const cash = audit.cash ? money(p.cash, 'Efectivo contado', true) : undefined;
  const count: Count = {
    id: eventId(command, 'count'),
    kind: initialOpening ? 'opening' : 'audit',
    shiftId: audit.shiftId,
    by: actor.id,
    at: command.at,
    receivedAt: at,
    cutoffAt: audit.cutoffAt,
    auditId: audit.id,
    auditMoment: audit.moment,
    auditScope: audit.scope,
    auditScheduleId: audit.scheduleId,
    auditReferenceCountId: audit.referenceCountId,
    requestedAt: audit.bookedAt,
    requestedBy: audit.by,
    blindAttempt: attempt,
    cash,
    expectedCash: audit.expectedCash,
    difference: cash === undefined ? undefined : cash - audit.expectedCash!,
    items,
    expectedItems: audit.expectedItems,
    differences: Object.fromEntries(
      Object.entries(items).map(([key, value]) => [key, value - (audit.expectedItems?.[key] ?? 0)]),
    ),
    itemLabels: {
      ...Object.fromEntries((audit.countFields ?? []).map(({ id, name }) => [id, name])),
      ...Object.fromEntries(
        (audit.openBags ?? []).map(({ id, name }) => ['liquid:' + id, 'Líquido · ' + name]),
      ),
    },
    auditBookItems: audit.auditBookItems,
    stockEventIds: audit.stockEventIds,
    openingVoidEventIds: audit.openingVoidEventIds,
    checklist,
    notes: String(p.notes ?? '').slice(0, 1500),
    ...(audit.scope === 'global' && {
      global: true,
      globalBatchId: audit.attempts?.[0] ?? eventId(command, 'count'),
    }),
    ...((audit.tanks?.length || audit.openBags?.length) && {
      machineLevels,
      machineCapacities,
      openBagLevels,
      tankReadings,
    }),
  };
  recordSupplyObservations(state, count);
  state.counts.push(count);
  const differs = countHasDifferences(count);
  if (attempt === 1 && differs && audit.opening) {
    audit.attempts = [count.id];
    return { referenceId: count.id, message: 'Hay diferencias. Vuelve a contar antes de ver lo esperado.' };
  }
  const requestId = eventId(command, 'audit-review');
  state.requests.push({
    id: requestId,
    type: 'difference',
    referenceId: count.id,
    by: actor.id,
    at,
    status: 'pending',
    notes: 'Arqueo por aprobar · ' + auditMomentLabels[audit.moment!],
  });
  if (shift && audit.opening && !shift.openingAuthorization) {
    shift.openingCountId ??= count.id;
    shift.blindOpening = {
      ...shift.blindOpening,
      auditCountIds: [...(audit.attempts ?? []), count.id],
      status: 'review',
      reviewReason: 'audit',
      scheduledAuditReviewId: requestId,
    };
  }
  delete settings.auditRequest;
  delete settings.auditId;
  return { referenceId: count.id, message: 'Arqueo registrado. Otro administrador debe aprobarlo.' };
}

export function reviewOperationalAudit(ctx: V4Context, count: Count, request: State['requests'][number]) {
  const { state, command, actor, at } = ctx;
  const p = command.payload;
  assert(
    actor.role === 'admin' && actor.online && auditCanReview(state, actor.id, count),
    'Debe revisar otro administrador, distinto de quien contó.',
    'FORBIDDEN',
  );
  assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
  assert(!p.reference, inventoryReferenceInSettings, 'FORBIDDEN');
  const notes = v4Note(p.notes);
  const review = p.approve && count.global ? prepareGlobalAuditReview(count, p) : undefined;
  const reviewedCount = globalAuditReviewedCount(count, review);
  if (p.approve && review?.adjustInventory !== false) {
    assert(!state.settings[0].auditId, 'Completa el arqueo en curso antes de aplicar los ajustes.');
    const superseded = approvedInventoryUpdatesSince(state, { ...count, receivedAt: count.cutoffAt });
    const bookCount = purchaseAdjustedCount(state, { ...reviewedCount, expectedItems: count.auditBookItems });
    const expected = countExpectedAfterVoids(state, bookCount);
    for (const [key, value] of Object.entries(reviewedCount.items)) {
      assert(
        !superseded.has(key) || value === expected[key],
        'Ya se ajustó un artículo desde el corte. Rechaza este arqueo y vuelve a contar.',
      );
    }
    const reconciled = count.global ? reconcileSealedBags(ctx, bookCount) : {};
    for (const [key, value] of Object.entries(reviewedCount.items)) {
      const previous = count.global
        ? (bookCount.expectedItems?.[key] ?? 0) + (reconciled[key] ?? 0)
        : (expected[key] ?? 0);
      v4Move(
        ctx,
        key,
        supplyAuditAdjustment(ctx, reviewedCount, key, value - previous),
        'audit_adjustment',
        count.id,
      );
    }
  }
  request.status = p.approve ? 'approved' : 'rejected';
  request.reviewedBy = actor.id;
  request.reviewedAt = at;
  request.resolutionNotes = notes;
  if (review) request.globalAuditReview = review;
  const shift = state.shifts.find((s) => s.id === count.shiftId);
  if (shift?.blindOpening?.scheduledAuditReviewId === request.id) {
    delete shift.blindOpening.scheduledAuditReviewId;
    if (!shift.openingAuthorization && shift.blindOpening.status === 'review') {
      // Aprobar el arqueo de apertura aprueba la apertura en el mismo paso:
      // ya no hace falta "Autorizar apertura" después.
      shift.blindOpening.status = p.approve ? 'reviewed' : 'pending';
      if (p.approve && reviewedCount.cash !== undefined) shift.base = reviewedCount.cash;
      if (p.approve) {
        ((shift.operationsReview ??= {}).countResolutions ??= {})[count.id] = { at, by: actor.id, notes };
        shift.openedAt ??= command.at;
        shift.authorizedBy ??= actor.id;
        shift.openingAuthorization = { mode: 'admin', reason: 'audit', at, by: actor.id, notes };
        shift.blindOpening.review = { by: actor.id, at, notes };
      } else {
        if (shift.openingCountId === count.id) delete shift.openingCountId;
        delete shift.blindOpening.auditCountIds;
        if (count.auditScope === 'global') {
          const settings = state.settings[0];
          if (!settings.auditId) {
            const selection = operationalAuditSelection(state, 'global', true, []);
            startOperationalAudit(
              state,
              command,
              at,
              {
                ...selection,
                scope: 'global',
                by: count.requestedBy ?? request.by,
                bookedAt: count.requestedAt ?? count.at,
                scheduleId: count.auditScheduleId,
              },
              'next_opening',
              shift,
            );
          } else {
            shift.v5GlobalStatus = 'due';
          }
        }
      }
    }
  }
  return {
    referenceId: request.id,
    message:
      review?.adjustInventory === false
        ? 'Arqueo aprobado sin ajustar inventario.'
        : p.approve
          ? 'Arqueo aprobado.'
          : 'Arqueo rechazado.',
  };
}
