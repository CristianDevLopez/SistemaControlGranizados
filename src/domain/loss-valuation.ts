import { mermaDate } from './mermas.ts';
import { operatingDay, recordBusinessDate } from './operating-day.ts';
import type { Request, State } from './types.ts';
import { candies } from './v4-catalog.ts';
import { presentations } from './v5-inventory.ts';
import type { Merma } from './v4-types.ts';

type Cost = NonNullable<Merma['costBreakdown']>[string];

// MR-15: toda merma lleva costo. Sin compra anterior se usa la primera compra posterior y queda
// como «estimado», con la fecha de esa compra. `later: false` reproduce la regla anterior y sirve para
// reconstruir el desglose de pérdidas viejas que no lo guardaron.
function componentValue(
  state: State,
  article: string,
  at: string,
  { later = true }: { later?: boolean } = {},
): Omit<Cost, 'quantity'> {
  const settings = state.settings[0];
  if (article === 'cash') return { unitCost: 1, source: 'real' };
  const candy = candies(state).find((item) => item.id === article);
  const configured = presentations(state);
  const portion = configured.find((item) => 'candy_pack:' + item.id === article);
  const candidates = new Map([[article, candy?.perBag ?? 1]]);
  if (article.startsWith('cup:'))
    candidates.set(article.replace('cup:', 'package:'), settings.cupPackageUnits);
  if (article.startsWith('liquid:'))
    candidates.set(article.replace('liquid:', 'sealed_bag:'), settings.bagOunces);
  for (const item of configured.filter((item) => item.candyId === article))
    candidates.set('candy_pack:' + item.id, item.contents);
  const purchases = state.shipments.filter(
    (item) =>
      item.status !== 'voided' &&
      (!item.expenseId ||
        state.expenses.some((expense) => expense.id === item.expenseId && expense.status === 'approved')),
  );
  const priced = (shipment: State['shipments'][number]) =>
    shipment.items.find((item) => candidates.has(item.article) && item.unitCost > 0);
  for (const shipment of purchases.filter((item) => item.at <= at).sort((a, b) => b.at.localeCompare(a.at))) {
    const row = priced(shipment);
    if (row) return { unitCost: row.unitCost / candidates.get(row.article)!, source: 'real' };
  }
  if (later)
    for (const shipment of purchases
      .filter((item) => item.at > at)
      .sort((a, b) => a.at.localeCompare(b.at))) {
      const row = priced(shipment);
      if (row)
        return {
          unitCost: row.unitCost / candidates.get(row.article)!,
          source: 'estimated',
          purchaseAt: shipment.at,
        };
    }
  const reference = configured.find((item) => item.candyId === article && item.active && item.cost > 0);
  const supply = settings.v5?.supplyCatalog?.find((item) => item.id === article && item.cost > 0);
  const estimate =
    portion?.cost ||
    (reference && reference.cost / reference.contents) ||
    (candy && candy.cost / candy.perBag) ||
    (supply && supply.cost / supply.contents) ||
    0;
  return { unitCost: estimate, source: estimate ? 'estimated' : 'missing' };
}

/** Sin costo, o con un costo que no salió de una compra: lo reemplaza la compra cuando llega. */
const provisional = (row: Pick<Cost, 'source' | 'purchaseAt'>) =>
  row.source === 'missing' || (row.source === 'estimated' && !row.purchaseAt);

export function lossCostBreakdown(state: State, items: Record<string, number>, at: string) {
  return Object.fromEntries(
    Object.entries(items).map(([article, quantity]) => [
      article,
      { quantity, ...componentValue(state, article, at) },
    ]),
  );
}

export function totalLossCost(breakdown: NonNullable<Merma['costBreakdown']>) {
  return Object.values(breakdown).reduce((total, item) => total + item.quantity * item.unitCost, 0);
}

export function revalueCurrentMonthLosses(before: State, state: State, at: string, by: string) {
  const month = operatingDay(state.settings[0], at).slice(0, 7);
  const oldIds = new Set(before.requests.filter((request) => request.merma).map((request) => request.id));
  for (const request of state.requests) {
    const loss = request.merma;
    if (!loss || loss.superseded || !oldIds.has(request.id)) continue;
    // El costo que salió de una compra solo cambia dentro del mes operativo. Lo que quedó sin costo, o
    // con un costo de catálogo, es provisional: se ajusta con la compra aunque sea de un mes anterior
    // (MR-15).
    const currentMonth = recordBusinessDate(state, request).startsWith(month);
    if (!currentMonth && !loss.costMissing && !Object.values(loss.costBreakdown ?? {}).some(provisional))
      continue;
    const lossAt = mermaDate(state, request);
    const items = { [loss.article]: loss.quantity, ...(loss.emptyCup ? {} : loss.components) };
    const breakdown =
      loss.costBreakdown ??
      Object.fromEntries(
        Object.entries(items).map(([article, quantity]) => [
          article,
          { quantity, ...componentValue(before, article, lossAt, { later: false }) },
        ]),
      );
    if (!loss.costBreakdown && Math.abs(totalLossCost(breakdown) - loss.unitCost * loss.quantity) > 0.000001)
      continue;
    const changed: string[] = [];
    for (const [article, row] of Object.entries(breakdown)) {
      if (row.source === 'real') continue;
      let next: Omit<Cost, 'quantity'> | undefined;
      if (currentMonth) {
        const previous = componentValue(before, article, at);
        const now = componentValue(state, article, at);
        const hadPresentation = before.settings[0].v5?.presentations?.some(
          (item) => (item.candyId === article || 'candy_pack:' + item.id === article) && item.cost > 0,
        );
        const hasPresentation = state.settings[0].v5?.presentations?.some(
          (item) => (item.candyId === article || 'candy_pack:' + item.id === article) && item.cost > 0,
        );
        if (
          (now.source === 'real' && previous.source !== 'real') ||
          (now.source === 'estimated' &&
            (previous.source === 'missing' || (!hadPresentation && hasPresentation)))
        )
          next = now;
      }
      if (!next && provisional(row)) {
        const filled = componentValue(state, article, lossAt);
        const fromPurchase = filled.source === 'real' || !!filled.purchaseAt;
        if (row.source === 'missing' ? filled.source !== 'missing' : fromPurchase) next = filled;
      }
      if (!next) continue;
      breakdown[article] = { quantity: row.quantity, ...next };
      changed.push(article);
    }
    if (!changed.length) continue;
    const previousTotal = loss.unitCost * loss.quantity;
    const nextTotal = totalLossCost(breakdown);
    loss.costBreakdown = breakdown;
    loss.unitCost = nextTotal / loss.quantity;
    loss.costMissing = Object.values(breakdown).some((entry) => entry.source === 'missing');
    for (const recovery of loss.recoveries)
      if (recovery.kind === 'product' || recovery.kind === 'surplus')
        recovery.amount = recovery.quantity * loss.unitCost;
    loss.history.push({
      by,
      at,
      notes: `Costo actualizado de $${previousTotal} a $${nextTotal} COP · ${changed.join(', ')}`,
    });
  }
}
