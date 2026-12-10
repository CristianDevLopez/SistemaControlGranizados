import { expenseParts, logisticsKind } from './expense-parts.ts';
import { purchaseContributions, purchaseLineAmount } from './expense-correction.ts';
import { recordBusinessDate } from './operating-day.ts';
import { logisticsRules, orderLogistics } from './purchase-logistics.ts';
import { receiptLineReview } from './receipt-review.ts';
import type { State } from './types.ts';

export const logisticsLabels = {
  freight: 'Flete y transporte',
  commission: 'Comisiones',
  other: 'Otros de logística',
};
type Kind = keyof typeof logisticsLabels;
type Costs = Record<Kind, number>;
const emptyCosts = (): Costs => ({ freight: 0, commission: 0, other: 0 });

export function logistics(state: State, month?: string) {
  const rules = logisticsRules(state);
  const receiptsByShipment = new Map<string, State['receipts']>();
  for (const receipt of state.receipts) {
    const related = receiptsByShipment.get(receipt.shipmentId) ?? [];
    related.push(receipt);
    receiptsByShipment.set(receipt.shipmentId, related);
  }
  const shipments = state.shipments
    .filter((shipment) => shipment.status !== 'voided')
    .map((shipment) => {
      const receipts = receiptsByShipment.get(shipment.id) ?? [];
      const sent = shipment.items.reduce((sum, item) => sum + purchaseLineAmount(item), 0);
      let received = shipment.directPurchase ? sent : 0;
      let losses = 0;
      if (shipment.inventoryReplaced) {
        const stock = purchaseContributions(state, shipment);
        received = shipment.items.reduce(
          (amount, item) =>
            amount +
            (purchaseLineAmount(item) *
              stock
                .filter((row) => row.article === item.article)
                .reduce((sum, row) => sum + row.quantity, 0)) /
              item.quantity,
          0,
        );
        const receiptIds = new Set(receipts.map((row) => row.id));
        for (const { merma } of state.requests)
          if (merma?.receiptId && receiptIds.has(merma.receiptId) && !merma.superseded)
            losses += merma.quantity * merma.unitCost;
      } else if (!shipment.directPurchase)
        for (const item of shipment.items) {
          const { article } = item;
          const unitCost = purchaseLineAmount(item) / item.quantity;
          for (const receipt of receipts) {
            const total = receipt.items[article] ?? 0;
            const bad = Math.max(
              0,
              (receipt.damaged[article] ?? 0) - (receiptLineReview(state, receipt, article)?.good ?? 0),
            );
            const lost =
              receipt.missing?.[article] === 'lost'
                ? Math.max(0, (receipt.expected?.[article] ?? 0) - total)
                : 0;
            received += (total - bad) * unitCost;
            losses += (bad + lost) * unitCost;
          }
        }
      const bags = shipment.items.reduce(
        (sum, item) => sum + (item.article.startsWith('sealed_bag:') ? item.quantity : 0),
        0,
      );
      const basis = orderLogistics(
        rules,
        bags,
        shipment.items.some((item) => !item.article.startsWith('sealed_bag:')),
      );
      return { shipment, sent, received, losses, basis, costs: emptyCosts() };
    });
  const byId = new Map(shipments.map((row) => [row.shipment.id, row]));
  const totals = emptyCosts();
  let undistributed = 0;
  const expenses = state.expenses.flatMap((expense) => {
    if (
      expense.shipmentId ||
      expense.status === 'voided' ||
      expense.status === 'rejected' ||
      (month && !recordBusinessDate(state, expense).startsWith(month))
    )
      return [];
    return expenseParts(state, expense).flatMap((part) => {
      const kind = logisticsKind(part);
      if (!kind) return [];
      const linked = [...new Set(part.shipmentIds)].flatMap((id) => byId.get(id) ?? []);
      const estimates = linked.map(({ basis }) =>
        kind === 'commission'
          ? basis.commission
          : kind === 'freight' && basis.boxes
            ? basis.freight + basis.otherFreight
            : 0,
      );
      const weights = estimates.every((weight) => weight > 0)
        ? estimates
        : linked.map(({ received }) => received);
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      const approved = expense.status === 'approved';
      if (approved) totals[kind] += part.amount;
      if (approved && !total) undistributed += part.amount;
      let cumulative = 0;
      let assigned = 0;
      const shares = linked.map(({ shipment, costs }, index) => {
        cumulative += weights[index];
        const rounded = total ? Math.round((part.amount * cumulative) / total) : 0;
        const amount = rounded - assigned;
        assigned = rounded;
        if (approved) costs[kind] += amount;
        return { shipment, amount };
      });
      return [{ expense, part, kind, shares }];
    });
  });
  const allocations = new Map(
    shipments.flatMap(({ shipment, costs }) => {
      const amount = costs.freight + costs.commission + costs.other;
      return amount ? [[shipment.id, amount] as const] : [];
    }),
  );
  return { shipments, expenses, totals, undistributed, allocations };
}
