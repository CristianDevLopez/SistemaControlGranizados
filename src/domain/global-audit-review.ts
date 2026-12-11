import { assert, money, quantity } from './engine.ts';
import type { Count, GlobalAuditReview, Request } from './types.ts';

export function prepareGlobalAuditReview(
  count: Count,
  { items, cash, adjustInventory, reference }: Record<string, unknown>,
): GlobalAuditReview {
  assert(
    adjustInventory === undefined || typeof adjustInventory === 'boolean',
    'Elige cómo confirmar el arqueo.',
  );
  assert(
    reference !== true || adjustInventory !== false,
    'Para elegir una referencia, confirma con ajuste de inventario.',
  );
  assert(
    items === undefined || (!!items && typeof items === 'object' && !Array.isArray(items)),
    'Las cantidades revisadas son inválidas.',
  );
  const corrections: [string, number][] = [];
  for (const [article, value] of Object.entries(items ?? {})) {
    assert(Object.hasOwn(count.items, article), 'Solo puedes corregir artículos incluidos en el arqueo.');
    const label = count.itemLabels?.[article] ?? 'Cantidad revisada';
    const amount = quantity(value, label, 1_000_000, true);
    assert(article.startsWith('liquid:') || Number.isInteger(amount), label + ' debe ser un número entero.');
    if (amount !== count.items[article]) corrections.push([article, amount]);
  }
  if (cash !== undefined) {
    assert(count.cash !== undefined, 'El arqueo no incluye efectivo.');
    cash = money(cash, 'Efectivo revisado', true);
  }
  return {
    adjustInventory: adjustInventory !== false,
    items: Object.fromEntries(corrections),
    ...(typeof cash === 'number' && cash !== count.cash && { cash }),
  };
}

export function globalAuditReviewedCount(count: Count, review?: GlobalAuditReview): Count {
  if (!review || (!Object.keys(review.items).length && review.cash === undefined)) return count;
  return {
    ...count,
    items: { ...count.items, ...review.items },
    differences: {
      ...count.differences,
      ...Object.fromEntries(
        Object.entries(review.items).map(([article, value]) => [
          article,
          value - (count.expectedItems?.[article] ?? 0),
        ]),
      ),
    },
    ...(review.cash !== undefined && {
      cash: review.cash,
      difference: review.cash - (count.expectedCash ?? 0),
    }),
  };
}

export function approvedGlobalAuditReview(requests: Request[], countId: string) {
  return requests.find(
    (request) =>
      request.referenceId === countId && request.status === 'approved' && request.globalAuditReview,
  )?.globalAuditReview;
}
