import type { Count, ID, Request, Shift, State } from './types.ts';

/**
 * Principio 3: lo pendiente explica, nunca bloquea.
 *
 * Un daño pendiente no mueve el inventario hasta que se decide, pero el conteo de apertura o cierre
 * lo da por explicado: espera lo que queda después del daño y guarda cuáles explicó
 * (`Count.explainedDamage`, solo de artículos contados). Así, después del ajuste del conteo, el
 * inventario queda en lo contado más lo dañado pendiente:
 * - si se aprueba, baja lo reportado y queda la merma «Reportadas»;
 * - si se rechaza, baja lo reportado y pasa a merma «Cierre» solo lo que de verdad falta según
 *   ese conteo: un sobrante del conteo se explica primero por el daño que no pasó.
 */

/** Lo que un daño saca del inventario: el detalle del reporte, o el artículo del formulario anterior. */
export function damageComponents(request: Request): Record<string, number> {
  if (request.reportedLoss) return request.reportedLoss.components;
  return request.article && request.quantity ? { [request.article]: request.quantity } : {};
}

/** Daños pendientes, por solicitud, limitados a los artículos indicados (los contados). */
export function pendingDamage(state: State, articles: Iterable<string>) {
  const keys = new Set(articles);
  const result: Record<ID, Record<string, number>> = {};
  for (const request of state.requests) {
    if (request.type !== 'damage' || request.status !== 'pending') continue;
    const parts = Object.fromEntries(
      Object.entries(damageComponents(request)).filter(([article, n]) => keys.has(article) && n > 0),
    );
    if (Object.keys(parts).length) result[request.id] = parts;
  }
  return result;
}

export function damageTotals(damages: Record<ID, Record<string, number>>) {
  const result: Record<string, number> = {};
  for (const parts of Object.values(damages))
    for (const [article, n] of Object.entries(parts)) result[article] = (result[article] ?? 0) + n;
  return result;
}

/** El conteo vigente del cierre de un turno: el revisado si ya se confirmó, si no el del cajero. */
function closingCount(state: State, shift: Shift) {
  const reviewed = shift.closingReview?.status === 'approved' ? shift.closingReview.countId : undefined;
  return (
    (reviewed && state.counts.find((count) => count.id === reviewed)) ||
    state.counts.find((count) => count.id === shift.closingCountId)
  );
}

/**
 * El conteo que dio por explicado un daño: el cierre del turno que lo reportó y, si no, el primer
 * conteo vigente de apertura o cierre que lo explicó.
 */
export function explainingCount(state: State, request: Request): Count | undefined {
  const own = state.shifts.find((shift) => shift.id === request.referenceId);
  const ownClosing = own && closingCount(state, own);
  if (ownClosing?.explainedDamage?.[request.id]) return ownClosing;
  const cutoff = (count: Count) => count.cutoffAt ?? count.at;
  return state.shifts
    .flatMap((shift) => [
      state.counts.find((count) => count.id === shift.openingCountId),
      closingCount(state, shift),
    ])
    .filter((count): count is Count => !!count?.explainedDamage?.[request.id])
    .sort((a, b) => cutoff(a).localeCompare(cutoff(b)))[0];
}

/** Lo reportado en daños ya rechazados que este conteo daba por explicados. */
function rejectedReported(state: State, count: Count, article: string, exclude?: ID) {
  let total = 0;
  for (const [id, parts] of Object.entries(count.explainedDamage ?? {}))
    if (id !== exclude && state.requests.find((request) => request.id === id)?.status === 'rejected')
      total += parts[article] ?? 0;
  return total;
}

/** Parte del sobrante de un conteo que se explica por daños rechazados: ya no es un sobrante real. */
export function absorbedSurplus(state: State, count: Count, article: string) {
  const surplus = Math.max(0, count.differences?.[article] ?? 0);
  return Math.min(surplus, rejectedReported(state, count, article));
}

/**
 * Lo que de verdad falta al rechazar un daño que `count` daba por explicado. Ejemplo: 20 vasos,
 * 4 reportados y se cuentan 18 (sobran 2 frente a los 16 esperados): al rechazar faltan 2, no 4.
 */
export function rejectedShortage(state: State, count: Count, requestId: ID) {
  const result: Record<string, number> = {};
  for (const [article, reported] of Object.entries(count.explainedDamage?.[requestId] ?? {})) {
    const surplus = Math.max(0, count.differences?.[article] ?? 0);
    const others = rejectedReported(state, count, article, requestId);
    const absorbed = Math.min(surplus, others + reported) - Math.min(surplus, others);
    if (reported - absorbed > 0) result[article] = reported - absorbed;
  }
  return result;
}

/**
 * Daños que `count` daba por explicados y se rechazaron antes de revisar ese cierre: el inventario ya
 * bajó, pero su merma todavía no existe. La decide la revisión con el conteo definitivo, así que
 * ese cierre ya no puede aprobarse solo.
 */
export function rejectedAwaitingReview(state: State, count: Count) {
  return Object.keys(count.explainedDamage ?? {}).filter(
    (requestId) =>
      state.requests.find((request) => request.id === requestId)?.status === 'rejected' &&
      !state.requests.some(
        (request) => request.merma && !request.merma.superseded && request.merma.sourceId === requestId,
      ),
  );
}
