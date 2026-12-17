import { COLLECTIONS, type Collection } from '../domain/types.ts';
import type { RawDelta, RawSnapshot } from './raw-cache.ts';

type Row = Record<string, unknown>;

const SUMMED = new Set(['shifts', 'orders', 'payments', 'stock', 'sizes', 'settings']);
const field = (value: unknown, key: string) =>
  value && typeof value === 'object' ? (value as Row)[key] : undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : []);

/** Conteos de un turno que employeeView puede mostrar (los mismos que la vista compacta incluye). */
function countRefs(shift: Row): unknown[] {
  const visible = field(shift.blindOpening, 'depth') || shift.visibleClosing;
  return [
    ...(visible
      ? [
          ...list(field(shift.blindClosing, 'countIds')),
          field(shift.closingReview, 'countId'),
          ...list(field(shift.closingFlow, 'versions')).map((version) => field(version, 'countId')),
        ]
      : []),
    ...list(field(shift.blindOpening, 'countIds')),
    ...list(shift.v5GlobalCountIds),
  ].filter((id) => id !== undefined && id !== null);
}

/**
 * Una vista compacta (dexter_branch_read_staff_compact) solo admite un delta que no toque lo que
 * entregó sumado ni cite filas que no trajo. Si lo hace, el backend vuelve a leerla. Pagos,
 * movimientos, conteos y recepciones son inmutables y el turno de un registro nunca cambia.
 */
export function staffDeltaApplies(snapshot: RawSnapshot, delta: RawDelta): boolean {
  const history = snapshot.state.staffHistory;
  if (!history) return true;
  // Un borrado de algo que pudo quedar sumado (o que cambia cómo se suma) obliga a releer.
  if (delta.deleted?.some((row) => SUMMED.has(row.collection))) return false;
  const changes = (delta.changes ?? {}) as Partial<Record<Collection, Row[]>>;
  const settled = new Set(Object.keys(history.shiftPayments));
  const known = (collection: Collection, id: unknown) =>
    typeof id === 'string' &&
    ((snapshot.state[collection] as { id: string }[]).some((row) => row.id === id) ||
      (changes[collection] ?? []).some((row) => row?.id === id));
  const settledId = (value: unknown) => typeof value === 'string' && settled.has(value);
  const settledCash = (value: unknown) =>
    typeof value === 'string' && value.startsWith('cash:') && settled.has(value.slice(5));
  const horizon = history.horizon ? Date.parse(history.horizon) : undefined;

  for (const row of changes.settings ?? []) {
    const before = snapshot.state.settings.find((item) => item.id === row.id);
    if (JSON.stringify(row.rehearsalBaseline) !== JSON.stringify(before?.rehearsalBaseline)) return false;
  }
  for (const row of changes.sizes ?? []) {
    const before = snapshot.state.sizes.find((item) => item.id === row.id);
    if (!before || before.cups !== row.cups) return false;
  }
  for (const collection of COLLECTIONS) {
    for (const row of changes[collection] ?? []) {
      if (!row || typeof row !== 'object') continue;
      if (collection === 'shifts' && settledId(row.id)) return false;
      if (
        settledId(row.shiftId) ||
        settledId(row.executionShiftId) ||
        settledCash(row.from) ||
        settledCash(row.to)
      )
        return false;
    }
  }
  for (const row of changes.shifts ?? []) {
    if (countRefs(row).some((id) => !known('counts', id))) return false;
    // Un turno que se abre cambia qué aperturas, conteos y recepciones viajan; uno cerrado que
    // cambia su hora de cierre mueve el corte de las recepciones (merchandiseArrivals).
    const before = snapshot.state.shifts.find((item) => item.id === row.id);
    if (row.status === 'open' && before?.status !== 'open') return false;
    if (before && before.status !== 'open' && row.closedAt !== before.closedAt) return false;
  }
  for (const row of changes.orders ?? [])
    for (const source of [row.paymentTransferFromId, row.replacesId])
      if (source !== undefined && source !== null && !known('orders', source)) return false;
  for (const row of changes.payments ?? [])
    if (row.reversesId && !known('payments', row.reversesId)) return false;
  for (const row of changes.requests ?? []) {
    if (row.type === 'payment_change' && !known('orders', row.referenceId)) return false;
    if (
      row.type === 'difference' &&
      row.status === 'pending' &&
      !row.liquidAlert &&
      !known('counts', row.referenceId)
    )
      return false;
  }
  for (const row of changes.transfers ?? []) {
    const corrects = (row.profitShare as Row | undefined)?.correctsId;
    if (corrects && !known('transfers', corrects)) return false;
  }
  for (const row of changes.receipts ?? []) if (!known('shipments', row.shipmentId)) return false;
  if (horizon !== undefined)
    for (const row of [...(changes.packages ?? []), ...(changes.bags ?? [])])
      if (!(Date.parse(String(row.openedAt)) >= horizon)) return false;
  return true;
}
