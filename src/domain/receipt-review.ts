import type { Receipt, State } from './types.ts';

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
