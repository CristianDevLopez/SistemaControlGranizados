import type { State } from './types.ts';
import { assert, stockBalances, usesCupPackages } from './engine.ts';
import { addDays } from './business-date.ts';
import { operatingDay, recordBusinessDate, shiftBusinessDate } from './operating-day.ts';
import { additionRecipe, candies, candyRecipe } from './v4-catalog.ts';
import { hasAlcohol, liquidPortions, orderedFlavors } from './flavors.ts';
import { machines, packageArticle, presentations } from './v5-inventory.ts';
import { candyPerformance } from './performance-report.ts';
import { supplies } from './supplies.ts';
import { COOLER_SIZE_ID } from './initial.ts';

export interface LogisticsRules {
  commissionPerBag: number;
  freightPerBox: number;
  bagsPerBox: number;
  otherFreight: number;
}
export interface PurchaseSettings {
  logistics?: Partial<LogisticsRules>;
  cupWastePercent?: number;
  tankBottomOz?: number;
  suppliers?: { id: string; name: string }[];
  articles?: Record<string, { supplierId?: string; multiple: number }>;
}
export const defaultLogistics: LogisticsRules = {
  commissionPerBag: 5000,
  freightPerBox: 20000,
  bagsPerBox: 4,
  otherFreight: 150000,
};
export const defaultSuppliers = [
  { id: 'frolix', name: 'Frolix' },
  { id: 'qap', name: 'QAP' },
  { id: 'vasos', name: 'Proveedor de vasos' },
];
export function orderSuppliers(state: State) {
  return state.settings[0].purchase?.suppliers ?? defaultSuppliers;
}
export function logisticsRules(state: State): LogisticsRules {
  return { ...defaultLogistics, ...state.settings[0].purchase?.logistics };
}
export function orderLogistics(rules: LogisticsRules, bags: number, hasOtherGoods: boolean) {
  const boxes = Math.ceil(bags / rules.bagsPerBox);
  const commission = bags * rules.commissionPerBag,
    freight = boxes * rules.freightPerBox;
  const otherFreight = hasOtherGoods ? rules.otherFreight : 0;
  return { boxes, commission, freight, otherFreight, total: commission + freight + otherFreight };
}
const dayIndex = (day: string) => new Date(day + 'T12:00:00Z').getUTCDay();
const week = () => Array<number>(7).fill(0);

function weeklySales(state: State, at: string, today: string) {
  const cutoff = Date.parse(at);
  const first = addDays(today, -27),
    result = new Map<string, number[]>();
  const sizes = new Map(state.sizes.map((s) => [s.id, s]));
  const observedDays = new Set(
    state.shifts
      .filter(
        (s) =>
          s.openedAt &&
          Date.parse(s.openedAt) <= cutoff &&
          ['open', 'closed', 'provisional'].includes(s.status),
      )
      .map((s) => shiftBusinessDate(state, s))
      .filter((d) => d >= first && d <= today),
  );
  for (const order of state.orders) {
    if (
      !['paid', 'void_requested'].includes(order.status) ||
      Date.parse(order.paidAt ?? order.createdAt) > cutoff
    )
      continue;
    const day = order.businessDate ?? recordBusinessDate(state, order);
    if (day < first || day > today) continue;
    observedDays.add(day);
    const weekday = dayIndex(day);
    const add = (id: string, n: number) => {
      const samples = result.get(id) ?? week();
      samples[weekday] += n;
      result.set(id, samples);
    };
    for (const line of order.lines) {
      const recipe = line.recipe ?? sizes.get(line.sizeId);
      if (recipe) {
        if (line.sizeId === COOLER_SIZE_ID) add('nevera', line.quantity);
        else add('cup:' + line.sizeId, line.quantity * recipe.cups);
        if (hasAlcohol(line, state.flavors)) add('coronita', line.quantity * recipe.beers);
        for (const p of liquidPortions(line, recipe.ounces * line.quantity))
          add('liquid:' + p.flavorId, p.ounces);
      }
      for (const [id, n] of Object.entries(line.candyRecipe ?? candyRecipe(state, line.sizeId)))
        add(id, n * line.quantity);
    }
    if (order.additionConsumption) {
      for (const [id, n] of Object.entries(order.additionConsumption)) add(id, n);
    } else
      for (const a of order.additions ?? [])
        for (const [id, n] of Object.entries(additionRecipe(state, a.id))) add(id, n * a.quantity);
  }
  const occurrences = week();
  for (const d of observedDays) occurrences[dayIndex(d)]++;
  for (const amounts of result.values())
    for (let i = 0; i < 7; i++) amounts[i] /= Math.max(1, occurrences[i]);
  return result;
}

type Group = 'liquid' | 'cups' | 'candy' | 'other';
type Article = { id: string; name: string; unit: string; group: Group; supplierId: string; multiple: number };
export function purchaseArticles(state: State): Article[] {
  const setting = state.settings[0],
    pieces = setting.cupPackageUnits;
  const candyIds = new Set(candies(state).map((c) => c.id));
  const rows: Article[] = [];
  const add = (id: string, name: string, unit: string, group: Group, supplierId = '', multiple = 1) =>
    rows.push({ id, name, unit, group, supplierId, multiple, ...setting.purchase?.articles?.[id] });
  for (const f of orderedFlavors(state.flavors.filter((f) => f.active)))
    add('sealed_bag:' + f.id, f.name, 'bolsas', 'liquid', 'frolix', 4);
  for (const s of state.sizes.filter((s) => s.active && usesCupPackages(s)))
    add('package:' + s.id, 'Vasos ' + s.name, 'paquetes de ' + pieces, 'cups', 'vasos');
  for (const p of presentations(state).filter(
    (p) => p.active && candies(state).some((c) => c.id === p.candyId && c.active !== false),
  ))
    add(packageArticle(p.id), p.name, 'paquetes', 'candy', 'qap');
  if (state.sizes.some((s) => s.id === COOLER_SIZE_ID && s.active))
    add('nevera', 'Neveras', 'unidades', 'other');
  add('coronita', 'Coronitas', 'unidades', 'other');
  for (const s of supplies(state).filter(
    (s) =>
      s.initialized &&
      !candyIds.has(s.id) &&
      !setting.v5?.supplyCatalog?.some((c) => c.id === s.id && !c.active),
  ))
    add(s.id, s.name, s.unit, 'other');
  return rows;
}

function recentPrices(state: State, at: string) {
  const cutoff = Date.parse(at),
    prices = new Map<string, { price: number; time: number }>();
  for (const s of state.shipments) {
    if (s.status === 'voided') continue;
    const time = Date.parse(s.at);
    if (time > cutoff) continue;
    for (const item of s.items) {
      if (time >= (prices.get(item.article)?.time ?? -Infinity))
        prices.set(item.article, { price: item.unitCost, time });
    }
  }
  return prices;
}

function coverage(today: string, rates: number[], balance: number, horizon: number) {
  const weekly = rates.reduce((sum, n) => sum + n, 0);
  if (!weekly) return { demand: 0, until: null };
  const next = (i: number) => rates[(dayIndex(today) + 1 + i) % 7];
  let demand = Math.floor(horizon / 7) * weekly;
  for (let i = 0; i < horizon % 7; i++) demand += next(i);
  if (balance <= 0) return { demand, until: today };
  const wholeWeeks = Math.max(0, Math.ceil(balance / weekly) - 1);
  let left = balance - wholeWeeks * weekly,
    i = 0;
  for (; i < 6; i++) {
    left -= next(i);
    if (left <= 1e-8) break;
  }
  const days = wholeWeeks * 7 + i + 1;
  return { demand, until: days < 2_000_000 ? addDays(today, days) : null };
}

export function purchaseHistory(state: State, at: string) {
  const settings = state.settings[0],
    config = settings.purchase;
  const today = operatingDay(settings, at);
  const lead = Math.ceil(settings.v5?.deliveryDays ?? 0),
    reserve = Math.ceil(settings.v5?.safetyDays ?? 0);
  const balances = stockBalances(state, at),
    sales = weeklySales(state, at, today),
    prices = recentPrices(state, at);
  const packs = presentations(state),
    equipment = machines(state),
    articles = purchaseArticles(state);
  const measured = new Map(
    candyPerformance(state).map((p) => {
      const samples = p.intervals.filter(
        (i) => Date.parse(i.to) <= Date.parse(at) && i.sold > 0 && i.contents > 0,
      );
      return [
        p.presentationId,
        samples.length
          ? samples.reduce((sum, i) => sum + i.sold, 0) / samples.reduce((sum, i) => sum + i.contents, 0)
          : null,
      ];
    }),
  );
  // A candy can have several package sizes. Buy the most recent active presentation and use all available contents once.
  const latestPackPrice = (presentationId: string, candyId: string) => {
    const pack = prices.get(packageArticle(presentationId));
    // Las compras anteriores a las presentaciones identificaban el paquete habitual por su dulce.
    const legacy = presentationId === candyId ? prices.get(candyId) : undefined;
    return legacy && legacy.time > (pack?.time ?? -Infinity) ? legacy : pack;
  };
  const preferred = new Map<string, string>();
  for (const p of packs.filter((p) => p.active)) {
    const current = preferred.get(p.candyId);
    if (
      !current ||
      (latestPackPrice(p.id, p.candyId)?.time ?? -Infinity) >
        (latestPackPrice(current, p.candyId)?.time ?? -Infinity)
    )
      preferred.set(p.candyId, p.id);
  }
  const rows = articles.map((a) => {
    let source = a.id,
      factor = 1,
      balance = balances[a.id] ?? 0,
      cost = prices.get(a.id)?.price ?? null;
    let measuredYield = false;
    if (a.group === 'liquid') {
      const id = a.id.slice('sealed_bag:'.length);
      source = 'liquid:' + id;
      factor = settings.bagOunces;
      const total = balance + (balances[source] ?? 0) / factor;
      balance =
        total -
        Math.min(
          Math.max(0, total),
          (equipment.filter((m) => m.flavorId === id).length * (config?.tankBottomOz ?? 50)) / factor,
        );
    } else if (a.group === 'cups') {
      source = a.id.replace('package:', 'cup:');
      balance += (balances[source] ?? 0) / settings.cupPackageUnits;
      factor = settings.cupPackageUnits / (1 + (config?.cupWastePercent ?? 4) / 100);
      const loosePrice = prices.get(source);
      if (loosePrice && loosePrice.time > (prices.get(a.id)?.time ?? -Infinity))
        cost = loosePrice.price * settings.cupPackageUnits;
    } else if (a.group === 'candy') {
      const p = packs.find((p) => packageArticle(p.id) === a.id)!;
      factor = p.contents * (measured.get(p.id) ?? 1);
      if (preferred.get(p.candyId) === p.id) {
        source = p.candyId;
        measuredYield = measured.get(p.id) != null;
        balance += (balances[source] ?? 0) / factor;
        for (const alt of packs.filter((other) => other.id !== p.id && other.candyId === p.candyId)) {
          balance +=
            ((balances[packageArticle(alt.id)] ?? 0) * alt.contents * (measured.get(alt.id) ?? 1)) / factor;
        }
      }
      cost = latestPackPrice(p.id, p.candyId)?.price ?? null;
    }
    const rates = (sales.get(source) ?? week()).map((n) => n / factor);
    return { ...a, balance, rates, unitCost: cost, measuredYield };
  });
  return { today, lead, reserve, rows };
}
export function projectPurchase(history: ReturnType<typeof purchaseHistory>, horizon: number) {
  assert(Number.isInteger(horizon) && horizon >= 8 && horizon <= 90, 'Elige entre 8 y 90 días.');
  const { today, lead, reserve } = history,
    target = addDays(today, horizon);
  const rows = history.rows.map(({ rates, ...a }) => {
    const { balance } = a;
    const { until, demand } = coverage(today, rates, balance, horizon);
    const suggested =
      demand > 0 ? Math.ceil(Math.max(0, demand - balance - 1e-8) / a.multiple) * a.multiple : 0;
    return { ...a, until, orderBy: until ? addDays(until, -lead - reserve) : null, suggested, demand };
  });
  const local = rows.filter((r) => r.until && r.until < addDays(today, lead)).map((r) => r.name);
  const dueDates = rows.flatMap((r) => (r.orderBy ? [r.orderBy] : [])).sort();
  return {
    today,
    target,
    nextOrder: addDays(target, -lead - reserve),
    firstOrder: dueDates.at(0) ?? null,
    local,
    rows,
  };
}
export function purchasePlan(state: State, at: string, horizon = 44) {
  return projectPurchase(purchaseHistory(state, at), horizon);
}
export function purchaseNoticeDate({
  today,
  firstOrder,
}: Pick<ReturnType<typeof purchasePlan>, 'today' | 'firstOrder'>) {
  return firstOrder && firstOrder <= addDays(today, 3) ? firstOrder : null;
}
export type PurchaseRow = ReturnType<typeof purchasePlan>['rows'][number];
export function orderAmounts(rows: PurchaseRow[], overrides: Record<string, number>, rules: LogisticsRules) {
  let goods = 0,
    bags = 0,
    other = false;
  const missing: string[] = [];
  const selected = rows.map((r) => {
    const quantity = overrides[r.id] ?? r.suggested;
    assert(
      Number.isSafeInteger(quantity) && quantity >= 0 && quantity % r.multiple === 0,
      'Revisa la cantidad de ' + r.name + '.',
    );
    if (quantity > 0) {
      if (r.unitCost === null) missing.push(r.name);
      else goods += quantity * r.unitCost;
      if (r.group === 'liquid') bags += quantity;
      else other = true;
    }
    return { ...r, quantity };
  });
  const logistics = orderLogistics(rules, bags, other);
  return { selected, logistics, goods, missing, total: goods + logistics.total };
}
