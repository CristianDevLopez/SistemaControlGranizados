import type { Expense, ExpenseSplit, State } from './types.ts';
import { expenseCategories } from './v4-catalog.ts';
import type { ExpenseCategory } from './v4-types.ts';

const normalizedCategory = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');
const legacyLogistics = /^(?:fletes?\b|transportes?\b|comision(?:es)?(?: de compras?)?$)/;

export function expenseParts(state: State, expense: Expense): ExpenseSplit[] {
  if (expense.splits?.length) return expense.splits;
  const classification = expense.classification ??
    expenseCategories(state).find((category) => category.name === expense.category) ?? {
      name: expense.category,
      group: legacyLogistics.test(normalizedCategory(expense.category)) ? 'Logística' : 'Sin grupo',
      nature: 'Gasto',
      behavior: 'Variable',
    };
  return [
    {
      classification,
      amount: expense.amount,
      shipmentIds: expense.shipmentIds ?? (expense.shipmentId ? [expense.shipmentId] : undefined),
    },
  ];
}

export function logisticsKind({
  classification,
}: Pick<ExpenseSplit, 'classification'>): 'freight' | 'commission' | 'other' | undefined {
  if (classification.group !== 'Logística') return;
  const name = normalizedCategory(classification.name);
  if (/\bcomision(?:es)?\b/.test(name)) return 'commission';
  if (/\b(?:flete[s]?|transporte[s]?)\b/.test(name)) return 'freight';
  return 'other';
}

export function canLinkLogistics(part: { classification: ExpenseCategory }) {
  const kind = logisticsKind(part);
  return kind === 'freight' || kind === 'commission';
}
