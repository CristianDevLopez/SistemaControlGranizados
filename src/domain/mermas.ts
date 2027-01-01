import { businessDay } from './business-date.ts';
import type { Request, State } from './types.ts';
import type { Merma } from './v4-types.ts';

export const lossTrackingFrom = (state: State) => state.settings[0].v4?.lossTrackingFrom;

export function inLossPeriod(state: State, at: string) {
  const from = lossTrackingFrom(state);
  return !from || businessDay(at) >= from;
}

// Use the original operation date even when an administrator reviews it later.
export function mermaDate(state: State, request: Request): string {
  const m = request.merma;
  if (!m) return request.at;
  if (m.accountingAt) return m.accountingAt;
  const payment = m.paymentId && state.payments.find((item) => item.id === m.paymentId);
  if (payment) return payment.at;
  const count = state.counts.find((c) => c.id === m.sourceId);
  const original = count?.revisesId ? state.counts.find((c) => c.id === count.revisesId) : count;
  const shiftCount =
    ['Cierre', 'Efectivo'].includes(m.type) && m.shiftId && !m.orderId
      ? state.counts.find((c) => c.shiftId === m.shiftId && c.kind === 'closing' && !c.revisesId)
      : undefined;
  const source = original ?? shiftCount;
  const order = m.orderId ? state.orders.find((o) => o.id === m.orderId) : undefined;
  return (
    source?.cutoffAt ??
    source?.at ??
    state.receipts.find((r) => r.id === m.receiptId)?.at ??
    state.requests.find((r) => r.id === m.sourceId)?.at ??
    order?.originalAt ??
    order?.createdAt ??
    request.at
  );
}

export function currentMerma(state: State, request: Request) {
  const receiptId = request.merma?.receiptId;
  const shipmentId = receiptId && state.receipts.find((row) => row.id === receiptId)?.shipmentId;
  return (
    !!request.merma &&
    !request.merma.superseded &&
    (!shipmentId || !state.shipments.some((row) => row.id === shipmentId && row.status === 'voided')) &&
    inLossPeriod(state, request.merma.posterior ? request.at : mermaDate(state, request))
  );
}

/**
 * MR-19 y MR-23: precio de venta de lo que faltó en el cuadre, que es lo único que se mide como venta.
 * Un daño (reportado, de transporte o de dulces) y el vaso que se reclasificó como vacío valen solo su
 * costo de mercancía, aunque un reporte anterior haya guardado un precio de venta.
 */
export function lostSaleValue(request: Request) {
  const loss = request.merma;
  return !loss || loss.type !== 'Cierre' || loss.article === 'cash' || loss.emptyCup
    ? 0
    : loss.saleValue * loss.quantity;
}

export function canReclassifyServedLoss(loss: Merma) {
  return (
    loss.type === 'Cierre' &&
    !loss.reportedLossId &&
    !loss.orderId &&
    loss.article.startsWith('cup:') &&
    loss.saleValue === 0 &&
    (loss.emptyCup || !Object.keys(loss.components ?? {}).length)
  );
}

export function lossOrigin(loss: Merma) {
  if (loss.article === 'cash') return 'Faltante de efectivo';
  return {
    Cierre: 'Faltante de conteo',
    Efectivo: 'Faltante de efectivo',
    Transporte: 'Daño o faltante de transporte',
    Daños: 'Daño reportado',
    Dulces: 'Diferencia de dulces',
    Reportadas: 'Daño reportado',
  }[loss.type];
}

export function turnLosses(state: State, shiftId: string, article: string) {
  return state.requests.filter((request) => {
    const loss = request.merma;
    return (
      loss && !loss.superseded && loss.shiftId === shiftId && loss.article === article && !loss.paymentId
    );
  });
}

export function recognizedTurnLoss(state: State, shiftId: string, article: string) {
  return turnLosses(state, shiftId, article).reduce((total, request) => total + request.merma!.quantity, 0);
}

export function coverTurnShortage(state: State, shiftId: string, article: string, shortage: number) {
  const links: { requestId: string; quantity: number }[] = [];
  let uncovered = shortage;
  for (const request of turnLosses(state, shiftId, article)) {
    const quantity = Math.min(uncovered, request.merma!.quantity);
    if (!quantity) continue;
    links.push({ requestId: request.id, quantity });
    uncovered -= quantity;
    if (!uncovered) break;
  }
  return { links, uncovered };
}

export function resolvePackageLoss(
  state: State,
  shiftId: string,
  article: string,
  packages: number,
  openingId: string,
  by: string,
  at: string,
) {
  let remaining = packages;
  for (const request of turnLosses(state, shiftId, article)) {
    const loss = request.merma!;
    if (loss.state !== 'open' && loss.state !== 'partial') continue;
    const available = loss.quantity - loss.recoveries.reduce((sum, entry) => sum + entry.quantity, 0);
    const quantity = Math.min(remaining, available);
    if (quantity <= 0) continue;
    const notes = 'El paquete se había abierto en el turno. Se explicó el faltante de paquetes.';
    loss.recoveries.push({
      id: `${openingId}:${request.id}`,
      at,
      by,
      kind: 'surplus',
      quantity,
      amount: quantity * loss.unitCost,
      notes,
      from: openingId,
    });
    loss.state = quantity === available ? 'reconciled' : 'partial';
    loss.history.push({ at, by, notes });
    remaining -= quantity;
    if (!remaining) break;
  }
}
