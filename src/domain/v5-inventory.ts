import {
  voidOpening,
  pendingOpeningVoid,
  priorOpeningCount,
  openingVoidDeltasSince,
  countExpectedAfterVoids,
  effectiveOpeningMovements,
} from './opening-void.ts';
import { businessDay } from './business-date.ts';
import { purchaseAdjustedCount } from './expense-correction.ts';
import {
  approvedGlobalAuditReview,
  globalAuditReviewedCount,
  prepareGlobalAuditReview,
} from './global-audit-review.ts';
import { tankReading, legacyTankReading } from './tank-levels.ts';
import { assert, articles, eventId, quantity, stockBalances, cashExpected } from './engine.ts';
import { candies, componentCost } from './v4-catalog.ts';
import { assertNewArticleName, assertRenamedArticleName, duplicateSupplyIds } from './article-names.ts';
import { hasPermission } from './access.ts';
import {
  effectiveSupplyObservations,
  recordSupplyObservations,
  supplyAuditAdjustment,
} from './supply-consumption.ts';
import { v4Move, v4Note, v4Notify, addMerma, type V4Context } from './v4-runtime.ts';
import type { State, Count, Shift } from './types.ts';

export interface CandyPresentation {
  id: string;
  candyId: string;
  name: string;
  contents: number;
  cost: number;
  active: boolean;
}
export interface MachineConfig {
  id: string;
  name: string;
  flavorId: string;
  liters: number;
  marks?: number[];
  marksVersion?: string;
  minLiters?: number;
  maxLiters?: number;
}
export interface V5InventorySettings {
  morningReadingsEnabled?: boolean;
  /** E1-06: al abrir bolsa, preguntar si la anterior quedó vacía. Apagado si no está. */
  askPreviousBagEmpty?: boolean;
  lossPhotoThreshold?: number;
  unexplainedThresholds?: Record<string, number>;
  activatedAt?: string;
  referenceCountId?: string;
  presentations?: CandyPresentation[];
  machines?: MachineConfig[];
  bagLossOunces?: number;
  supplyCatalog?: { id: string; name: string; contents: number; cost: number; active: boolean }[];
  deliveryDays?: number;
  safetyDays?: number;
  candyAlertsEnabled?: boolean;
  liquidAlertToleranceOunces?: number;
  liquidAlertHalfBagOunces?: number;
  liquidAlertSealedCountOunces?: number;
  cupPackageHintMargin?: number;
  scheduledCatalog?: { id: string; effectiveAt: string; by: string; payload: Record<string, unknown> }[];
}
export const packageArticle = (id: string) => 'candy_pack:' + id;
export const isGlobalCountApproved = (state: State, count: Count) =>
  !!count.global &&
  !count.revisesId &&
  state.requests.some(
    (r) => r.type === 'difference' && r.referenceId === count.id && r.status === 'approved',
  );
export function presentations(state: State): CandyPresentation[] {
  const configured = state.settings[0].v5?.presentations ?? [];
  return [
    ...configured,
    ...candies(state)
      .filter((c) => !configured.some((p) => p.candyId === c.id))
      .map((c) => ({
        id: c.id,
        candyId: c.id,
        name: c.name,
        contents: c.id === 'supply:minichicles' ? 35.27 : c.perBag,
        cost: c.cost,
        active: c.active !== false,
      })),
  ];
}
const DEFAULT_MACHINE_LITERS = 12;
const OUNCES_PER_LITER = 33.8140227;
export const machineFractions = [0, 1 / 8, 0.25, 1 / 3, 0.5, 2 / 3];
/** Fracciones que siguen siendo legibles para reproducir comandos de versiones anteriores. */
export const legacyMachineFractions = [0, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1];
export const openBagFractions = [0, 1 / 8, 1 / 3, 0.5, 0.75, 7 / 8];
export const machines = (state: State): MachineConfig[] => {
  const configured = state.settings[0].v5?.machines;
  if (configured?.length)
    return configured.map((m) => ({
      ...m,
      liters: m.liters || DEFAULT_MACHINE_LITERS,
      minLiters: m.minLiters ?? (m.liters || DEFAULT_MACHINE_LITERS) / 8,
      maxLiters: m.maxLiters ?? (m.liters || DEFAULT_MACHINE_LITERS) / 2,
    }));
  return state.flavors
    .filter((f) => f.active)
    .map((f) => ({
      id: f.id,
      name: f.name,
      flavorId: f.id,
      liters: DEFAULT_MACHINE_LITERS,
      minLiters: DEFAULT_MACHINE_LITERS / 8,
      maxLiters: DEFAULT_MACHINE_LITERS / 2,
    }));
};
export const machineVolumeOunces = (machine: MachineConfig, fraction: number) =>
  Math.round(machine.liters * fraction * OUNCES_PER_LITER * 100) / 100;
export const openBagVolumeOunces = (state: State, flavorId: string, fraction: number) =>
  Math.round(state.settings[0].bagOunces * fraction * 100) / 100;
export const netBagOunces = (state: State) =>
  state.settings[0].bagOunces - (state.settings[0].v5?.bagLossOunces ?? 2.9);
/**
 * Paquete de un dulce que ya no se vende (presentación o dulce inactivo) y que no tiene saldo.
 * No se pide contar: si queda alguno en la tienda (saldo mayor que 0) se sigue contando.
 */
export function isRetiredCandyPack(state: State, id: string, balances: () => Record<string, number>) {
  if (!id.startsWith('candy_pack:')) return false;
  const presentation = presentations(state).find((p) => packageArticle(p.id) === id);
  if (!presentation) return false;
  const candy = candies(state).find((c) => c.id === presentation.candyId);
  return (!presentation.active || candy?.active === false) && (balances()[id] ?? 0) <= 0;
}
/**
 * Artículos que ya no se cuentan: paquetes de dulces retirados e insumos repetidos (con el nombre de
 * un artículo que ya existe), siempre que no tengan saldo. Si queda alguno en la tienda, se cuenta.
 */
export function retiredArticleIds(state: State, ids: Iterable<string>) {
  let balances: Record<string, number> | undefined;
  let duplicates: Set<string> | undefined;
  const balance = () => (balances ??= stockBalances(state));
  const retired = new Set<string>();
  for (const id of ids)
    if (
      isRetiredCandyPack(state, id, balance) ||
      (id.startsWith('supply:') &&
        (duplicates ??= duplicateSupplyIds(state)).has(id) &&
        (balance()[id] ?? 0) <= 0)
    )
      retired.add(id);
  return retired;
}
/** Quita de una lista de conteo los artículos retirados y sin saldo. */
export function withoutRetiredArticles<T extends { id: string }>(state: State, list: T[]): T[] {
  const retired = retiredArticleIds(
    state,
    list.map(({ id }) => id),
  );
  return retired.size ? list.filter(({ id }) => !retired.has(id)) : list;
}
export function globalArticles(state: State) {
  const candyIds = new Set(candies(state).map((c) => c.id));
  return withoutRetiredArticles(
    state,
    articles(state).filter((a) => !candyIds.has(a.id)),
  );
}
export function applyInventoryV5(ctx: V4Context) {
  const { state, actor, command, at } = ctx,
    p = command.payload as Record<string, any>;
  const config = (state.settings[0].v5 ??= {});
  if (p.action === 'global_count') {
    const shift = state.shifts.find((s) => s.id === p.shiftId && s.status === 'open');
    assert(
      shift && (actor.role === 'admin' || (shift.cashierId === actor.id && hasPermission(actor, 'shifts'))),
      'El arqueo corresponde al responsable del turno.',
      'FORBIDDEN',
    );
    if (shift.v5GlobalStatus === 'approved') {
      shift.v5GlobalRequestId = undefined;
      shift.v5GlobalCountIds = [];
    }
    assert(!shift.v5GlobalRequestId, 'El arqueo ya espera revisión.');
    shift.v5GlobalStatus = 'counting';
    const previous = (shift.v5GlobalCountIds ??= []);
    assert(previous.length < 2, 'Los dos conteos ya fueron presentados.');
    const items: Record<string, number> = {},
      levels: Record<string, number> = {},
      openBagLevels: Record<string, number> = {},
      machineCapacities: Record<string, number> = {};
    const tankReadings: import('./tank-levels.ts').TankReading[] = [];
    for (const a of globalArticles(state).filter((a) => !a.id.startsWith('liquid:'))) {
      const n = quantity(p.items?.[a.id], a.name, 1000000, true);
      assert(Number.isInteger(n), 'Cuenta paquetes o unidades enteras.');
      items[a.id] = n;
    }
    for (const m of machines(state)) {
      const reading = tankReading(m, p.machineZones?.[m.id]);
      const fraction = reading ? reading.liters / m.liters : Number(p.machineLevels?.[m.id]);
      assert(
        !!reading || machineFractions.includes(fraction) || legacyMachineFractions.includes(fraction),
        'Selecciona el nivel de ' + m.name,
      );
      tankReadings.push(reading ?? legacyTankReading(m, fraction));
      levels[m.id] = fraction;
      machineCapacities[m.id] = m.liters;
      const article = 'liquid:' + m.flavorId;
      items[article] = (items[article] ?? 0) + (reading?.ounces ?? machineVolumeOunces(m, fraction));
    }
    const activeFlavors = state.flavors.filter((flavor) => flavor.active);
    if (p.openBagLevels !== undefined) {
      for (const flavor of activeFlavors) {
        const fraction = Number(p.openBagLevels?.[flavor.id]);
        assert(openBagFractions.includes(fraction), 'Selecciona el resto de bolsa de ' + flavor.name);
        openBagLevels[flavor.id] = fraction;
        items['liquid:' + flavor.id] =
          (items['liquid:' + flavor.id] ?? 0) + openBagVolumeOunces(state, flavor.id, fraction);
      }
    }
    const balances = stockBalances(state),
      cash = quantity(p.cash, 'Efectivo', 1000000000, true);
    const expectedCash = cashExpected(state, shift.id);
    const differences = Object.fromEntries(
      Object.entries(items).map(([id, n]) => [id, n - (balances[id] ?? 0)]),
    );
    const id = eventId(command, 'global-count');
    const openingAudit = !shift.openingAuthorization && !shift.openingCountId;
    const count: Count = {
      id,
      kind: openingAudit ? 'opening' : 'audit',
      ...(openingAudit && shift.blindOpening?.depth && { auditMoment: 'next_opening' }),
      global: true,
      openingVoidEventIds: [...new Set(state.stock.filter((m) => m.openingId).map((m) => m.eventId))],
      globalBatchId: previous[0] ?? id,
      shiftId: shift.id,
      by: actor.id,
      at,
      blindAttempt: previous.length ? 2 : 1,
      cash,
      expectedCash,
      difference: cash - expectedCash,
      items,
      expectedItems: balances,
      differences,
      machineLevels: levels,
      openBagLevels,
      machineCapacities,
      tankReadings,
      stockEventIds: [
        ...new Set(state.stock.filter((m) => Date.parse(m.at) === Date.parse(at)).map((m) => m.eventId)),
      ],
      itemLabels: Object.fromEntries(globalArticles(state).map((a) => [a.id, a.name])),
      notes: String(p.notes ?? ''),
    };
    recordSupplyObservations(state, count);
    state.counts.push(count);
    previous.push(id);
    if (
      previous.length === 1 &&
      (cash !== expectedCash || Object.values(differences).some((n) => Math.abs(n) > 0.01))
    )
      return { referenceId: id, message: 'Primer arqueo guardado. Repite el conteo viendo los esperados.' };
    const requestId = eventId(command, 'global-review');
    state.requests.push({
      id: requestId,
      type: 'difference',
      referenceId: id,
      by: actor.id,
      at,
      status: 'pending',
      notes: 'Arqueo global por aprobar',
    });
    shift.v5GlobalRequestId = requestId;
    shift.v5GlobalStatus = 'review';
    if (!shift.openingAuthorization && ['pending', 'recount'].includes(shift.blindOpening?.status ?? ''))
      shift.blindOpening = { ...shift.blindOpening, status: 'review', reviewReason: 'audit' };
    return { referenceId: id, message: 'Arqueo enviado. Otro administrador debe aprobarlo.' };
  }
  if (p.action === 'register_article') {
    assert(
      actor.role === 'admin' ||
        ((actor.online || actor.primary) &&
          hasPermission(actor, 'expenses') &&
          state.shifts.some((s) => s.status === 'open' && s.cashierId === actor.id)),
      'La compra corresponde al administrador o al responsable de caja.',
      'FORBIDDEN',
    );
    const id = 'supply:' + eventId(command, 'new-article'),
      name = v4Note(p.name);
    assertNewArticleName(state, name);
    const contents = quantity(p.contents, 'Contenido del paquete', 1000000),
      cost = quantity(p.cost, 'Costo', 1000000000, true);
    if (p.category === 'Dulces') {
      assert(['unidades', 'oz', 'g'].includes(p.unit), 'Unidad base inválida.');
      (state.settings[0].v4 ??= {}).candies = [
        ...candies(state),
        { id, name, unit: p.unit, perBag: contents, cost, active: false },
      ];
    } else {
      assert(p.category === 'Insumos', 'Categoría inválida.');
      (config.supplyCatalog ??= []).push({ id, name, contents, cost, active: false });
    }
    return {
      referenceId: p.category === 'Dulces' ? packageArticle(id) : id,
      message: 'Artículo registrado para la compra. Su activación requiere aprobación administrativa.',
    };
  }
  assert(actor.role === 'admin', 'Esta operación requiere un administrador.', 'FORBIDDEN');
  if (p.action === 'global_review') {
    const request = state.requests.find((r) => r.id === p.requestId && r.status === 'pending');
    const count = state.counts.find((c) => c.id === request?.referenceId && c.global && !c.auditScope);
    const shift = state.shifts.find((s) => s.id === count?.shiftId);
    assert(request && count && shift, 'Arqueo pendiente no disponible.');
    assert(request.by !== actor.id, 'Otro administrador debe aprobar el conteo.', 'FORBIDDEN');
    const notes = v4Note(p.notes);
    assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
    assert(!p.reference, inventoryReferenceInSettings, 'FORBIDDEN');
    const review = p.approve ? prepareGlobalAuditReview(count, p) : undefined;
    request.status = p.approve === true ? 'approved' : 'rejected';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
    request.resolutionNotes = notes;
    if (p.approve !== true) {
      shift.v5GlobalRequestId = undefined;
      shift.v5GlobalCountIds = [];
      shift.v5GlobalStatus = 'due';
      if (
        !shift.openingAuthorization &&
        shift.blindOpening?.reviewReason === 'audit' &&
        !shift.openingCountId
      )
        shift.blindOpening = { ...shift.blindOpening, status: 'pending' };
      return { message: 'Arqueo rechazado. El responsable debe contar de nuevo.' };
    }
    request.globalAuditReview = review;
    const reviewedCount = globalAuditReviewedCount(count, review);
    if (review?.adjustInventory !== false) {
      const adjusted = purchaseAdjustedCount(state, reviewedCount);
      const sealedBagDeltas = reconcileSealedBags(ctx, adjusted);
      for (const [article, n] of Object.entries(reviewedCount.items)) {
        const difference = n - (adjusted.expectedItems?.[article] ?? 0);
        v4Move(
          ctx,
          article,
          supplyAuditAdjustment(ctx, reviewedCount, article, difference) - (sealedBagDeltas[article] ?? 0),
          'audit_adjustment',
          count.id,
        );
      }
    }
    shift.v5GlobalStatus = 'approved';
    const openingAudit = count.kind === 'opening' && !shift.openingAuthorization;
    if (openingAudit && !shift.openingCountId) {
      shift.openingCountId = count.id;
      shift.base = reviewedCount.cash ?? 0;
    } else if (reviewedCount.difference && reviewedCount.difference < 0)
      addMerma(ctx, {
        type: 'Efectivo',
        article: 'cash',
        quantity: -reviewedCount.difference,
        unitCost: 1,
        saleValue: 1,
        shiftId: shift.id,
        sourceId: count.id,
      });
    const prior = state.shifts.find((s) => s.id === shift.reconcileClosingId);
    if (
      review?.adjustInventory !== false &&
      prior?.closingReview?.inventoryVerification?.status === 'pending'
    )
      prior.closingReview.inventoryVerification = { status: 'verified', countId: count.id };
    if (openingAudit && count.auditMoment === 'next_opening') {
      shift.blindOpening = {
        ...shift.blindOpening,
        status: 'review',
        reviewReason: 'audit',
        auditCountIds: [count.id],
      };
      ((shift.operationsReview ??= {}).countResolutions ??= {})[count.id] = { at, by: actor.id, notes };
      v4Notify(ctx, 'apertura_diferencias', 'Apertura por autorizar · arqueo de apertura.', shift.id);
    } else if (
      !shift.openingAuthorization &&
      shift.blindOpening?.reviewReason === 'audit' &&
      shift.blindOpening.status === 'review'
    ) {
      shift.blindOpening = { ...shift.blindOpening, status: 'reviewed' };
    }
    if (review?.adjustInventory === false) return { message: 'Arqueo aprobado sin ajustar inventario.' };
    return { message: 'Arqueo aprobado.' };
  }
  if (p.action === 'inventory_reference') {
    const count = state.counts.find((c) => c.id === p.countId && isGlobalCountApproved(state, c));
    assert(count, 'Selecciona un arqueo global aprobado.');
    setInventoryReference(
      ctx,
      globalAuditReviewedCount(count, approvedGlobalAuditReview(state.requests, count.id)),
    );
    return { message: 'Nueva referencia de inventario seleccionada.' };
  }
  if (p.action === 'tank_capacity_correction') {
    const count = state.counts.find((c) => c.id === p.countId && isGlobalCountApproved(state, c));
    assert(
      count && businessDay(count.cutoffAt ?? count.at) === '2026-12-01',
      'Selecciona el arqueo aprobado del 1 de diciembre.',
    );
    assert(
      !state.stock.some((m) => m.referenceId === count.id && m.reason === 'tank_capacity_correction'),
      'La corrección de capacidad ya fue aplicada.',
    );
    let corrected = false;
    for (const [id, fraction] of Object.entries(count.machineLevels ?? {})) {
      const used = count.machineCapacities?.[id];
      if (used === undefined || used === 12) continue;
      const flavorId =
        count.tankReadings?.find((r) => r.machineId === id)?.flavorId ??
        machines(state).find((m) => m.id === id)?.flavorId;
      assert(flavorId, 'No se puede identificar el sabor del tanque original.');
      const delta = -fraction * (used - 12) * 33.8140227;
      if (delta) {
        v4Move(
          { ...ctx, at: count.cutoffAt ?? count.at },
          'liquid:' + flavorId,
          delta,
          'tank_capacity_correction',
          count.id,
          id,
        );
        corrected = true;
      }
    }
    assert(corrected, 'El arqueo no requiere corrección de capacidad.');
    return { referenceId: count.id, message: 'Corrección de capacidad de tanque (13 → 12 L)' };
  }
  if (p.action === 'inventory_configure') {
    if (p.machines !== undefined) {
      assert(
        Array.isArray(p.machines) && p.machines.length > 0 && p.machines.length <= 50,
        'Máquinas inválidas.',
      );
      assert(
        new Set(p.machines.map((m: any) => m.id)).size === p.machines.length,
        'Identificadores de tanque repetidos.',
      );
      config.machines = p.machines.map((m: any) => {
        assert(
          state.flavors.some((f) => f.id === m.flavorId),
          'Sabor de máquina desconocido.',
        );
        const liters = quantity(m.liters ?? DEFAULT_MACHINE_LITERS, 'Capacidad', 100);
        const marks = m.marks === undefined ? [] : m.marks;
        assert(
          Array.isArray(marks) &&
            marks.every(
              (n: unknown, i: number) =>
                typeof n === 'number' &&
                Number.isFinite(n) &&
                n > 0 &&
                n <= liters &&
                (!i || n > marks[i - 1]),
            ),
          'Las rayas deben ser litros positivos, ascendentes y dentro de la capacidad.',
        );
        const minLiters = quantity(marks[0] ?? m.minLiters ?? liters / 8, 'Marca de mínimo', liters, true);
        const maxLiters = quantity(marks.at(-1) ?? m.maxLiters ?? liters / 2, 'Llenado máximo', liters, true);
        assert(minLiters <= maxLiters, 'La marca de mínimo no puede superar el llenado máximo.');
        return {
          id: v4Note(m.id),
          name: v4Note(m.name),
          flavorId: m.flavorId,
          liters,
          minLiters,
          maxLiters,
          marks,
          marksVersion:
            config.machines?.find(
              (old) => old.id === m.id && JSON.stringify(old.marks ?? []) === JSON.stringify(marks),
            )?.marksVersion ?? command.id,
        };
      });
    }
    for (const key of [
      'bagLossOunces',
      'deliveryDays',
      'safetyDays',
      'lossPhotoThreshold',
      'liquidAlertToleranceOunces',
      'liquidAlertHalfBagOunces',
      'liquidAlertSealedCountOunces',
      'cupPackageHintMargin',
    ] as const)
      if (p[key] !== undefined)
        config[key] = quantity(
          p[key],
          key,
          key === 'lossPhotoThreshold'
            ? 1_000_000_000
            : key === 'bagLossOunces'
              ? state.settings[0].bagOunces
              : key === 'liquidAlertHalfBagOunces'
                ? state.settings[0].bagOunces
                : key === 'liquidAlertSealedCountOunces'
                  ? 10000
                  : key === 'cupPackageHintMargin'
                    ? state.settings[0].cupPackageUnits
                    : 365,
          true,
        );
    if (p.cupPackageHintMargin !== undefined)
      assert(Number.isInteger(config.cupPackageHintMargin), 'El margen de vasos debe ser entero.');
    if (p.morningReadingsEnabled !== undefined)
      config.morningReadingsEnabled = p.morningReadingsEnabled === true;
    if (p.unexplainedThresholds !== undefined) {
      assert(p.unexplainedThresholds && typeof p.unexplainedThresholds === 'object', 'Umbrales inválidos.');
      config.unexplainedThresholds = Object.fromEntries(
        Object.entries(p.unexplainedThresholds).map(([id, n]) => {
          assert(
            state.flavors.some((f) => f.id === id),
            'Sabor desconocido.',
          );
          return [id, quantity(n, 'Umbral', 100000, true)];
        }),
      );
    }
    if (p.candyAlertsEnabled !== undefined) config.candyAlertsEnabled = p.candyAlertsEnabled === true;
    if (p.askPreviousBagEmpty !== undefined) config.askPreviousBagEmpty = p.askPreviousBagEmpty === true;
    return { message: 'Configuración de inventario guardada.' };
  }
  if (p.action === 'supply_catalog') {
    const entry = config.supplyCatalog?.find((c) => c.id === p.id);
    assert(entry, 'Insumo desconocido.');
    const name = v4Note(p.name);
    assertRenamedArticleName(state, name, entry.name, entry.id);
    entry.name = name;
    entry.contents = quantity(p.contents, 'Contenido del paquete', 1000000);
    entry.cost = quantity(p.cost, 'Costo', 1000000000, true);
    entry.active = p.active === true;
    return { referenceId: entry.id, message: 'Insumo actualizado.' };
  }
  if (p.action === 'presentation') {
    const candy = candies(state).find((c) => c.id === p.candyId);
    assert(candy, 'Dulce desconocido.');
    const list = structuredClone(presentations(state)),
      id = String(p.id ?? 'presentation:' + eventId(command, 'presentation'));
    const name = v4Note(p.name);
    // Una presentación puede llamarse como su dulce o sus otras presentaciones, no como otro artículo.
    assertRenamedArticleName(state, name, list.find((item) => item.id === id)?.name, [
      candy.id,
      ...list.filter((item) => item.candyId === candy.id).map((item) => item.id),
      id,
    ]);
    const next = {
      id,
      candyId: candy.id,
      name,
      contents: quantity(p.contents, 'Contenido del paquete', 1000000),
      cost: quantity(p.cost, 'Costo del paquete', 1000000000, true),
      active: p.active !== false,
    };
    const old = list.findIndex((item) => item.id === id);
    if (old < 0) list.push(next);
    else list[old] = next;
    config.presentations = list;
    return { referenceId: id, message: 'Presentación guardada.' };
  }
  throw new Error('Operación de inventario desconocida.');
}

type V6Count = Count & {
  openBagLevels?: Record<string, number>;
  machineCapacities?: Record<string, number>;
};
type V6Bag = State['bags'][number] & {
  source?: 'manual' | 'count';
  levelBefore?: 'below_minimum' | 'above_minimum' | 'near_half' | 'unknown';
};

/**
 * Convierte una diferencia de bolsas selladas en aperturas registradas en el
 * conteo. Devuelve los movimientos ya aplicados para que quien revisa el
 * conteo no los vuelva a aplicar como un ajuste líquido directo.
 */
export function reconcileSealedBags(ctx: V4Context, count: Count): Record<string, number> {
  const { state, actor, command, at } = ctx;
  const movementContext = { ...ctx, at: count.cutoffAt ?? count.at };
  const config = state.settings[0].v5;
  if (!config?.activatedAt) return {};
  const countAt = Date.parse(count.cutoffAt ?? count.at);
  const applied: Record<string, number> = openingVoidDeltasSince(state, count);
  const expectedItems = countExpectedAfterVoids(state, count);
  const add = (article: string, amount: number) => {
    applied[article] = (applied[article] ?? 0) + amount;
  };

  for (const flavor of state.flavors) {
    const sealed = `sealed_bag:${flavor.id}`;
    const liquid = `liquid:${flavor.id}`;
    if (!Object.hasOwn(count.items, sealed)) continue;
    const priorCount = priorOpeningCount(state, count, sealed);
    const priorAt = priorCount ? Date.parse(priorCount.cutoffAt ?? priorCount.at) : -Infinity;
    const expected = expectedItems[sealed] ?? 0;
    const difference = (count.items[sealed] ?? 0) - expected;
    if (!difference) continue;
    if (difference < 0) {
      const amount = -difference;
      for (let index = 0; index < amount; index++) {
        const id = eventId(command, `count-bag:${flavor.id}:${index}`);
        const bag = {
          id,
          flavorId: flavor.id,
          ounces: netBagOunces(state),
          openedAt: count.cutoffAt ?? count.at,
          by: actor.id,
          shiftId: count.shiftId,
          source: 'count' as const,
          levelBefore: 'unknown' as const,
        } as V6Bag;
        state.bags.push(bag as State['bags'][number]);
      }
      const ounces = netBagOunces(state) * amount;
      v4Move(movementContext, sealed, -amount, 'open_bag', count.id, 'count');
      v4Move(movementContext, liquid, ounces, 'open_bag', count.id, 'count-liquid');
      add(sealed, -amount);
      add(liquid, ounces);
      continue;
    }
    const openings = (state.bags as V6Bag[])
      .filter(
        (bag) =>
          bag.flavorId === flavor.id &&
          !bag.voidedAt &&
          (!Number.isFinite(priorAt) || Date.parse(bag.openedAt) > priorAt) &&
          Date.parse(bag.openedAt) <= countAt,
      )
      .sort(
        (a, b) =>
          Number(!!pendingOpeningVoid(state, b.id)) - Number(!!pendingOpeningVoid(state, a.id)) ||
          Date.parse(b.openedAt) - Date.parse(a.openedAt),
      );
    const toVoid = openings.slice(0, difference);
    for (const bag of toVoid) {
      for (const [article, delta] of Object.entries(voidOpening(ctx, bag, count))) add(article, delta);
    }
  }
  for (const presentation of presentations(state)) {
    const sealed = packageArticle(presentation.id),
      loose = presentation.candyId;
    if (!Object.hasOwn(count.items, sealed)) continue;
    const priorCount = priorOpeningCount(state, count, sealed);
    const priorAt = priorCount ? Date.parse(priorCount.cutoffAt ?? priorCount.at) : -Infinity;
    const difference = count.items[sealed] - (expectedItems[sealed] ?? 0);
    if (difference < 0) {
      for (let index = 0; index < -difference; index++)
        state.bags.push({
          id: eventId(command, `count-candy:${presentation.id}:${index}`),
          flavorId: 'candy:' + loose,
          ounces: presentation.contents,
          openedAt: count.cutoffAt ?? count.at,
          by: actor.id,
          shiftId: count.shiftId,
          source: 'count',
          candyLot: {
            candyId: loose,
            presentationId: presentation.id,
            unitCost: (componentCost(state, sealed, count.at) ?? presentation.cost) / presentation.contents,
          },
        });
      v4Move(movementContext, sealed, difference, 'open_candy', count.id, 'count-pack:' + presentation.id);
      v4Move(
        movementContext,
        loose,
        -difference * presentation.contents,
        'open_candy',
        count.id,
        'count-loose:' + presentation.id,
      );
      add(sealed, difference);
      add(loose, -difference * presentation.contents);
    } else if (difference > 0) {
      const eligible = state.bags
        .filter(
          (b) =>
            b.candyLot?.presentationId === presentation.id &&
            !b.voidedAt &&
            (!Number.isFinite(priorAt) || Date.parse(b.openedAt) > priorAt) &&
            Date.parse(b.openedAt) <= countAt,
        )
        .sort(
          (a, b) =>
            Number(!!pendingOpeningVoid(state, b.id)) - Number(!!pendingOpeningVoid(state, a.id)) ||
            b.openedAt.localeCompare(a.openedAt),
        )
        .slice(0, difference);
      for (const bag of eligible) {
        for (const [article, delta] of Object.entries(voidOpening(ctx, bag, count))) add(article, delta);
      }
    }
  }
  return applied;
}
export function openCandyPackage(ctx: V4Context, batch?: { shift: Shift; employeePreview: boolean }) {
  const { state, actor, command, at } = ctx,
    p = command.payload;
  assert(state.settings[0].v5?.activatedAt, 'Aprueba primero el arqueo global de referencia.');
  const shift = batch?.shift ?? state.shifts.find((s) => s.id === p.shiftId && s.status === 'open');
  assert(
    shift && hasPermission(actor, 'inventory') && (actor.role === 'admin' || shift.cashierId === actor.id),
    'Sin permiso para abrir el paquete.',
    'FORBIDDEN',
  );
  if (batch)
    assert(
      command.shiftId === shift.id && (p.shiftId === undefined || p.shiftId === shift.id),
      'El lote corresponde a otro turno.',
      'FORBIDDEN',
    );
  const catalog = new Map(
    presentations(state)
      .filter((item) => item.active)
      .map((item) => [item.id, item]),
  );
  const quantities = batch ? p.quantities : { [String(p.presentationId)]: p.count ?? p.quantity ?? 1 };
  assert(
    quantities && typeof quantities === 'object' && !Array.isArray(quantities),
    'Indica la cantidad de paquetes por presentación.',
  );
  // The cashier's local copy has no stock. The server always checks every presentation before writing.
  const balances = batch?.employeePreview ? undefined : stockBalances(state);
  const entries = Object.entries(quantities).map(([presentationId, value]) => {
    const presentation = catalog.get(presentationId);
    assert(presentation, 'Presentación no disponible.');
    const count = quantity(value, 'Cantidad de paquetes', 1000, !!batch);
    assert(Number.isInteger(count), 'La cantidad de paquetes debe ser entera.');
    const sealed = packageArticle(presentationId);
    assert(
      !count || !balances || (balances[sealed] ?? 0) >= count,
      `No quedan suficientes paquetes cerrados de ${presentation.name}. Registra la recepción o un conteo.`,
    );
    return { presentation, count, sealed };
  });
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  assert(total > 0 && total <= 1000, 'Agrega entre 1 y 1000 paquetes.');
  let referenceId: string | undefined;
  for (const { presentation, count, sealed } of entries) {
    if (!count) continue;
    const { id: presentationId, candyId, contents } = presentation;
    const unitCost = (componentCost(state, sealed, at) ?? presentation.cost) / contents;
    if (!batch) {
      v4Move(ctx, sealed, -count, 'open_candy', shift.id);
      v4Move(ctx, candyId, contents * count, 'open_candy', shift.id);
    }
    for (let index = 0; index < count; index++) {
      const tag = batch ? `:${presentationId}:${index}` : index === 0 ? '' : `:${index}`;
      const id = eventId(command, 'candy-lot' + tag);
      referenceId ??= id;
      if (batch) {
        v4Move(ctx, sealed, -1, 'open_candy', id);
        v4Move(ctx, candyId, contents, 'open_candy', id);
      }
      state.bags.push({
        id,
        flavorId: 'candy:' + candyId,
        ounces: contents,
        openedAt: at,
        by: actor.id,
        shiftId: shift.id,
        openingEffect: {
          eventId: command.id,
          components: { [sealed]: -1, [candyId]: contents },
        },
        candyLot: { candyId, presentationId, unitCost },
      });
    }
  }
  return {
    referenceId,
    message:
      total === 1
        ? 'Paquete abierto. El consumo de la receta se descontará automáticamente.'
        : `${total} paquetes abiertos. El consumo de la receta se descontará automáticamente.`,
  };
}

// Lo que hace elegir una referencia nueva. Se muestra antes de proponerla y en la propuesta.
// Pedido de Cristian en el PR #49: la referencia solo cambia por Configuración, con aprobación de otro admin.
export const inventoryReferenceInSettings =
  'La referencia de inventario se cambia en Configuración › Inventario y la aprueba otro administrador.';
export const inventoryReferenceEffects =
  'Reinicia el rendimiento por bolsa, pasa los turnos anteriores a "Período de ensayo" y no deja volver a una referencia anterior.';

export function setInventoryReference(ctx: V4Context, count: Count) {
  const { state, command, actor, at } = ctx,
    config = (state.settings[0].v5 ??= {});
  const cutoff = count.cutoffAt ?? count.at;
  assert(
    !state.settings[0].rehearsalBaseline || cutoff > state.settings[0].rehearsalBaseline!.at,
    'Elige una referencia posterior.',
  );
  const wasActive = !!config.activatedAt;
  const items: Record<string, number> = { ...count.items, copita: 0 };
  for (const [article, observation] of Object.entries(effectiveSupplyObservations(state, count)))
    if (observation.pending) items[article] = count.expectedItems?.[article] ?? 0;
    else if (observation.corrected !== undefined) items[article] = observation.corrected;
  for (const c of candies(state))
    items[c.id] = wasActive
      ? (count.expectedItems?.[c.id] ?? 0) +
        state.stock
          .filter(
            (m) =>
              m.referenceId === count.id &&
              m.article === c.id &&
              ['open_candy', 'open_candy_void'].includes(m.reason),
          )
          .reduce((n, m) => n + m.quantity, 0)
      : 0;
  const baselineId = eventId(command, 'global-baseline');
  state.counts.push({
    ...structuredClone(count),
    id: baselineId,
    kind: 'audit',
    by: actor.id,
    revisesId: count.id,
    receivedAt: at,
    items,
    stockEventIds: [
      ...new Set([
        ...(count.stockEventIds ?? []),
        ...state.stock
          .filter(
            (move) =>
              move.referenceId === count.id &&
              move.at === cutoff &&
              ['open_bag', 'open_bag_void', 'open_candy', 'open_candy_void'].includes(move.reason),
          )
          .map((move) => move.eventId),
      ]),
    ],
    notes: 'Referencia aprobada del arqueo global',
  });
  state.settings[0].rehearsalBaseline = { countId: baselineId, at: cutoff, by: actor.id };
  // La activación es el inicio del histórico y no debe moverse al elegir una
  // referencia posterior. `referenceCountId` identifica la referencia vigente.
  config.activatedAt ??= cutoff;
  config.referenceCountId = count.id;
  config.presentations ??= presentations(state);
  for (const article of Object.keys(count.items).filter((id) => id.startsWith('supply:')))
    (state.settings[0].supplies ??= {})[article] = { unit: 'paquetes', initialized: true };
}

/** Una medición incompleta nunca impide abrir caja. */
export function captureMorningReadings(state: State, input: any): Count['morningReadings'] {
  if (state.settings[0].v5?.morningReadingsEnabled === false) return undefined;
  return captureTankReadings(state, input);
}

export function captureTankReadings(state: State, input: any, flavorId?: string): Count['morningReadings'] {
  if (!input) return undefined;
  const tanks: import('./tank-levels.ts').TankReading[] = [];
  const bags: Record<string, number> = {};
  const configured = machines(state).filter((machine) => !flavorId || machine.flavorId === flavorId);
  for (const m of configured) {
    const bag = input.openBagLevels?.[m.flavorId];
    if (bag === undefined || bag === '' || !openBagFractions.includes(Number(bag))) continue;
    const zone = tankReading(m, input.machineZones?.[m.id]);
    const raw = input.machineLevels?.[m.id];
    const fraction = raw === undefined || raw === '' ? NaN : Number(raw);
    if (!zone && !machineFractions.includes(fraction)) continue;
    tanks.push(zone ?? legacyTankReading(m, fraction));
    bags[m.flavorId] = Number(bag);
  }
  const complete = tanks.filter(
    (r) =>
      tanks.filter((t) => t.flavorId === r.flavorId).length ===
      configured.filter((m) => m.flavorId === r.flavorId).length,
  );
  const completeFlavors = new Set(complete.map((r) => r.flavorId));
  return complete.length
    ? {
        tanks: complete,
        openBagLevels: Object.fromEntries(Object.entries(bags).filter(([id]) => completeFlavors.has(id))),
        openBagOunces: Object.fromEntries(
          [...completeFlavors].map((id) => [id, openBagVolumeOunces(state, id, bags[id])]),
        ),
      }
    : undefined;
}
