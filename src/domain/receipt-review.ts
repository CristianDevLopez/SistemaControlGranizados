import type { Receipt, State } from './types.ts';

export function receiptBeforeCountDate(purchaseAt: string, cutoff: string) {
  return new Date(Math.max(Date.parse(purchaseAt), Date.parse(cutoff) - 1)).toISOString();
}

export const cleanReceiptReview = 'Revisada sola: sin novedades';

export function receiptIssues(receipt: Receipt) {
  return Object.keys({ ...receipt.expected, ...receipt.items }).filter(
    (article) =>
      (receipt.damaged[article] ?? 0) > 0 ||
      Boolean(receipt.missing?.[article]) ||
      Boolean(receipt.differences?.[article]),
  );
}

export function pendingReceiptReviews(state: State) {
  return state.receipts.filter(
    (receipt) =>
      receipt.v4 &&
      state.shipments.some(
        (shipment) => shipment.id === receipt.shipmentId && shipment.status !== 'voided',
      ) &&
      receiptIssues(receipt).some((article) => !receiptLineReview(state, receipt, article)),
  );
}

export function receiptReviewLabel(receipt: Receipt) {
  return (
    receipt.autoReviewed?.notes ??
    (receipt.v4 && !receiptIssues(receipt).length ? cleanReceiptReview : undefined)
  );
}

export function receiptLineReview(state: State, receipt: Receipt, article: string) {
  const legacy = receipt.reviewed?.[article];
  if (legacy) return legacy;
  const audit = state.audit.find(
    (row) => row.receiptReview?.receiptId === receipt.id && row.receiptReview.article === article,
  );
  if (!audit?.receiptReview) return;
  const { good, notes } = audit.receiptReview;
  return { by: audit.by, at: audit.receivedAt, good, notes };
}
