import type { State } from './types.ts';
// Identified by read-only production lookup; never match an expense solely by its amount.
export const CLAUDIA_EXPENSE_ID = '359621de-0f56-432b-8d5a-468467f135ec';
export const FROLIX_SHIPMENT_ID = '614f836c-7ec2-4f89-a725-e7c0ef931c64';
export function claudiaCorrection(state: State, expenseId: string) {
  const expense = state.expenses.find((e) => e.id === expenseId);
  const shipment = state.shipments.find((s) => s.id === FROLIX_SHIPMENT_ID);
  if (
    expenseId !== CLAUDIA_EXPENSE_ID ||
    expense?.amount !== 380000 ||
    expense.supplier.trim().toLowerCase() !== 'claudia' ||
    shipment?.supplier.trim().toLowerCase() !== 'frolix'
  )
    return undefined;
  if (expense.category === 'Comisión de compra' && expense.shipmentIds?.includes(FROLIX_SHIPMENT_ID))
    return undefined;
  return {
    category: 'Comisión de compra',
    shipmentIds: [FROLIX_SHIPMENT_ID],
    expectedAmount: 380000,
    notes:
      'Corrección solicitada v6: comisión de Claudia de $380.000 ligada a la compra de Frolix del 25 de noviembre. Se conserva el gasto original, sin repetir el pago.',
  };
}
