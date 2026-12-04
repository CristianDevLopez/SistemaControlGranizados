import { assert, eventId } from './engine.ts';
import { hasPermission } from './access.ts';
import type { Bag, Count, OpeningKind, Package, State } from './types.ts';
import { v4Move, v4Note, v4Notify, type V4Context } from './v4-runtime.ts';
import { countProcessIds } from './count-process.ts';
import { candies } from './v4-catalog.ts';

export const openingVoidReasons = [
  'Se tocó sin querer',
  'Se registró dos veces',
  'Sabor o tamaño equivocado',
  'Otro',
] as const;
export const COUNT_AFTER_OPENING =
  'Ya hubo un conteo después de esta apertura. Se corrige con el próximo conteo.';
export type Opening = Bag | Package;

export function openingKind(opening: Opening): OpeningKind {
  return 'sizeId' in opening ? 'package' : opening.candyLot ? 'candy' : 'bag';
}
export function findOpening(state: State, kind: OpeningKind, id: string): Opening | undefined {
  return (kind === 'package' ? state.packages : state.bags).find(
    (b) => b.id === id && openingKind(b) === kind,
  );
}
export function openingComponents(opening: Opening): Record<string, number> {
  if (opening.openingEffect) return opening.openingEffect.components;
  // Legacy records already retain the actual net ounces / units, independent of today's settings.
  if ('sizeId' in opening)
    return { ['package:' + opening.sizeId]: -1, ['cup:' + opening.sizeId]: opening.units };
  if (opening.candyLot)
    return {
      ['candy_pack:' + opening.candyLot.presentationId]: -1,
      [opening.candyLot.candyId]: opening.ounces,
    };
  return { ['sealed_bag:' + opening.flavorId]: -1, ['liquid:' + opening.flavorId]: opening.ounces };
}
export function openingName(state: State, opening: Opening) {
  if ('sizeId' in opening)
    return (
      'Paquete de vasos · ' + (state.sizes.find((s) => s.id === opening.sizeId)?.name ?? 'Tamaño archivado')
    );
  if (opening.candyLot)
    return (
      'Paquete de dulces · ' +
      (state.settings[0].v5?.presentations?.find((p) => p.id === opening.candyLot!.presentationId)?.name ??
        candies(state).find((c) => c.id === opening.candyLot!.candyId)?.name ??
        'Dulce archivado')
    );
  return (
    'Bolsa de líquido · ' + (state.flavors.find((f) => f.id === opening.flavorId)?.name ?? 'Sabor archivado')
  );
}
export function approvedPhysicalCount(state: State, count: Count) {
  if (count.kind === 'receipt' || count.revisesId) return false;
  if (count.global)
    return state.requests.some(
      (r) => r.referenceId === count.id && !r.liquidAlert && r.status === 'approved',
    );
  if (
    count.approvedAt ||
    state.settings[0].v5?.referenceCountId === count.id ||
    state.settings[0].rehearsalBaseline?.countId === count.id
  )
    return true;
  if (
    state.requests.some(
      (r) =>
        r.type === 'difference' && r.referenceId === count.id && !r.liquidAlert && r.status === 'approved',
    )
  )
    return true;
  if (
    state.audit.some(
      (a) => a.referenceId === count.id && (a.inventoryAdjustment || a.action === 'resolve_count'),
    )
  )
    return true;
  const shift = state.shifts.find((s) => s.id === count.shiftId);
  return (
    !!shift &&
    ((shift.closingReview?.status === 'approved' &&
      [shift.closingCountId, shift.closingReview.countId].includes(count.id)) ||
      (['reviewed', 'matched'].includes(shift.blindOpening?.status ?? '') &&
        [shift.openingCountId, shift.blindOpening?.auditCountIds?.at(-1)].includes(count.id)))
  );
}
export function latestArticleCount(
  state: State,
  article: string,
  before = Infinity,
  excluded = new Set<string>(),
) {
  return state.counts
    .filter(
      (c) =>
        !excluded.has(c.id) &&
        Object.hasOwn(c.items, article) &&
        approvedPhysicalCount(state, c) &&
        Date.parse(c.cutoffAt ?? c.at) <= before,
    )
    .sort((a, b) => Date.parse(b.cutoffAt ?? b.at) - Date.parse(a.cutoffAt ?? a.at))[0];
}
export function openingBlock(state: State, opening: Opening): string | undefined {
  if (opening.voidedAt) return 'Esta apertura ya está anulada.';
  if (opening.openingVoidBlock) return opening.openingVoidBlock;
  if (opening.openingVoidChecked) return undefined;
  const components = openingComponents(opening);
  if (Object.values(components).some((q) => !Number.isFinite(q) || q === 0))
    return 'Falta el detalle original. Se corrige con el próximo conteo.';
  for (const article of Object.keys(components)) {
    const count = latestArticleCount(state, article);
    if (!count) continue;
    const cutoff = Date.parse(count.cutoffAt ?? count.at),
      opened = Date.parse(opening.openedAt);
    if (
      opened < cutoff ||
      (opened === cutoff &&
        (!opening.openingEffect ||
          !count.stockEventIds ||
          count.stockEventIds.includes(opening.openingEffect.eventId)))
    )
      return COUNT_AFTER_OPENING;
  }
}
export function pendingOpeningVoid(state: State, id: string) {
  return state.requests.find(
    (r) => r.type === 'opening_void' && r.openingVoid?.openingId === id && r.status === 'pending',
  );
}

/** Only corrections received after this immutable count's snapshot affect its expected projection. */
export function openingVoidDeltasSince(state: State, count: Count) {
  const included = count.openingVoidEventIds ? new Set(count.openingVoidEventIds) : undefined;
  const result: Record<string, number> = {};
  for (const move of state.stock) {
    if (!move.openingId || !move.recordedAt || Date.parse(move.at) > Date.parse(count.cutoffAt ?? count.at))
      continue;
    if (
      included
        ? included.has(move.eventId)
        : Date.parse(move.recordedAt) <= Date.parse(count.receivedAt ?? count.at)
    )
      continue;
    result[move.article] = (result[move.article] ?? 0) + move.quantity;
  }
  return result;
}
export function countExpectedAfterVoids(state: State, count: Count) {
  const expected = { ...count.expectedItems };
  for (const [article, delta] of Object.entries(openingVoidDeltasSince(state, count)))
    expected[article] = (expected[article] ?? 0) + delta;
  return expected;
}

export function voidOpening(ctx: V4Context, opening: Opening, count?: Count) {
  const { state, actor, at } = ctx;
  assert(!opening.voidedAt, 'Esta apertura ya está anulada.');
  const request = pendingOpeningVoid(state, opening.id);
  const components = openingComponents(opening);
  assert(
    Object.values(components).every((q) => Number.isFinite(q) && q !== 0),
    'Falta el detalle original. Se corrige con el próximo conteo.',
  );
  const kind = openingKind(opening),
    effectiveAt = opening.openedAt;
  const reason =
    kind === 'bag' ? 'open_bag_void' : kind === 'candy' ? 'open_candy_void' : 'open_package_void';
  for (const [article, quantity] of Object.entries(components)) {
    const movementIndex = state.stock.length;
    v4Move(
      { ...ctx, at: effectiveAt },
      article,
      -quantity,
      reason,
      count?.id ?? opening.id,
      opening.id + ':' + article,
    );
    assert(
      state.stock.length > movementIndex,
      'Falta el detalle original. Se corrige con el próximo conteo.',
    );
    Object.assign(state.stock[movementIndex], { openingId: opening.id, recordedAt: at });
  }
  opening.voidedAt = at;
  opening.openingVoid = {
    requestId: request?.id,
    reason: request?.openingVoid?.reason ?? 'Diferencia en conteo',
    notes: request?.openingVoid?.notes,
    requestedBy: request?.by,
    requestedAt: request?.at,
    approvedBy: actor.id,
    approvedAt: at,
    effectiveAt,
    countId: count?.id,
  };
  if (request) {
    request.status = 'approved';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
    request.resolutionNotes = count ? 'Anulada al reconciliar el conteo aprobado.' : 'Apertura anulada.';
  }
  if (kind === 'bag') {
    const bag = opening as Bag;
    // Restore precisely the predecessors closed by this opening. A later valid opening still closes them.
    const next = state.bags
      .filter((b) => b.flavorId === bag.flavorId && !b.voidedAt && b.openedAt > bag.openedAt)
      .sort((a, b) => a.openedAt.localeCompare(b.openedAt))[0];
    for (const previous of state.bags.filter(
      (b) => b.flavorId === bag.flavorId && !b.voidedAt && b.openedAt <= bag.openedAt && b.id !== bag.id,
    )) {
      if (previous.exhaustedAt !== bag.openedAt) continue;
      const original = bag.openingEffect?.priorBags?.find((b) => b.id === previous.id);
      previous.exhaustedAt = original?.exhaustedAt ?? next?.openedAt;
      if (previous.exhaustedAt && previous.exhaustedAt === bag.openedAt)
        previous.exhaustedAt = next?.openedAt;
    }
  }
  for (const notification of state.notifications.filter((n) => request && n.referenceId === request.id))
    notification.resolved = { by: actor.name, at };
  return Object.fromEntries(Object.entries(components).map(([article, q]) => [article, -q]));
}

export function applyOpeningVoid(ctx: V4Context) {
  const { state, actor, command, at } = ctx,
    p = command.payload;
  if (p.action === 'request_opening_void') {
    assert(['bag', 'candy', 'package'].includes(String(p.kind)), 'Selecciona una apertura.');
    const opening = findOpening(state, p.kind as OpeningKind, String(p.openingId));
    assert(opening, 'Apertura no disponible.');
    assert(hasPermission(actor, 'inventory'), 'Sin permiso para inventario.', 'FORBIDDEN');
    if (actor.role !== 'admin')
      assert(
        state.shifts.some((s) => s.id === opening.shiftId && s.status === 'open' && s.cashierId === actor.id),
        'Solo puedes pedirlo para aperturas de tu turno abierto.',
        'FORBIDDEN',
      );
    const blocked = openingBlock(state, opening);
    assert(!blocked, blocked ?? 'Apertura no disponible.');
    assert(!pendingOpeningVoid(state, opening.id), 'Esta apertura ya tiene una anulación pendiente.');
    assert(
      openingVoidReasons.includes(p.reason as (typeof openingVoidReasons)[number]),
      'Selecciona el motivo.',
    );
    const notes = p.reason === 'Otro' ? v4Note(p.notes) : undefined;
    const id = eventId(command, 'opening-void');
    state.requests.push({
      id,
      type: 'opening_void',
      by: actor.id,
      at,
      referenceId: opening.id,
      status: 'pending',
      notes: String(p.reason),
      openingVoid: { kind: p.kind as OpeningKind, openingId: opening.id, reason: String(p.reason), notes },
    });
    v4Notify(
      ctx,
      'opening_void_requested',
      `Solicitud para anular la apertura de ${openingName(state, opening)} del ${new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' }).format(new Date(opening.openedAt))}.`,
      id,
    );
    return {
      referenceId: id,
      message:
        'Solicitud enviada. El inventario cambia cuando otro administrador la apruebe.' +
        (p.reason === 'Sabor o tamaño equivocado' ? ' Recuerda registrar aparte la apertura correcta.' : ''),
    };
  }
  assert(
    actor.role === 'admin' && actor.online && p.offline !== true,
    'La revisión requiere un administrador con conexión.',
    'FORBIDDEN',
  );
  const request = state.requests.find(
    (r) => r.id === p.requestId && r.type === 'opening_void' && r.status === 'pending',
  );
  assert(request?.openingVoid, 'Solicitud pendiente no disponible.');
  assert(request.by !== actor.id, 'Otro administrador debe revisar tu solicitud.', 'FORBIDDEN');
  assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
  const notes = p.notes === undefined || p.notes === '' ? undefined : v4Note(p.notes);
  if (p.approve) {
    const opening = findOpening(state, request.openingVoid.kind, request.openingVoid.openingId);
    assert(opening, 'Apertura no disponible.');
    const blocked = openingBlock(state, opening);
    assert(!blocked, blocked ?? 'Apertura no disponible.');
    voidOpening(ctx, opening);
  } else {
    request.status = 'rejected';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
  }
  request.resolutionNotes = notes ?? (p.approve ? 'Apertura anulada.' : 'Solicitud rechazada.');
  for (const notice of state.notifications.filter((n) => n.referenceId === request.id))
    notice.resolved = { by: actor.name, at };
  return {
    referenceId: request.id,
    message: p.approve
      ? 'Apertura anulada. Inventario corregido.'
      : 'Solicitud rechazada. El inventario no cambia.',
  };
}

export function priorOpeningCount(state: State, count: Count, article: string) {
  return latestArticleCount(
    state,
    article,
    Date.parse(count.cutoffAt ?? count.at) - 1,
    countProcessIds(state, count),
  );
}

/** Reports ignore the original opening and its compensation, including one unit of a legacy candy batch. */
export function effectiveOpeningMovements(state: State) {
  const openings = [...state.bags, ...state.packages];
  const openingIds = new Set(openings.map((opening) => opening.id));
  const voided = openings.filter((b) => b.voidedAt);
  return state.stock
    .filter((m) => !['open_bag_void', 'open_candy_void', 'open_package_void'].includes(m.reason))
    .map((m) => {
      if (!['open_bag', 'open_candy', 'open_package'].includes(m.reason)) return m;
      let quantity = m.quantity;
      for (const opening of voided) {
        let matches =
          m.referenceId === opening.id ||
          (!openingIds.has(m.referenceId) && opening.openingEffect?.eventId === m.eventId);
        if (
          !matches &&
          m.reason === 'open_candy' &&
          'candyLot' in opening &&
          opening.candyLot &&
          opening.openedAt === m.at &&
          opening.shiftId === m.referenceId
        ) {
          const count = state.bags.filter(
            (b) =>
              b.candyLot?.presentationId === opening.candyLot?.presentationId &&
              b.openedAt === opening.openedAt,
          ).length;
          for (let i = 0; i < count; i++)
            if (eventId({ id: m.eventId }, i ? `candy-lot:${i}` : 'candy-lot') === opening.id) {
              matches = true;
              break;
            }
        }
        if (matches) quantity -= openingComponents(opening)[m.article] ?? 0;
      }
      return quantity === m.quantity ? m : { ...m, quantity };
    })
    .filter((m) => Math.abs(m.quantity) > 0.0000001);
}
