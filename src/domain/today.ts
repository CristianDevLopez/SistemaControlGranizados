import { addDays, periodStart } from './business-date.ts';
import { goalOccurrences } from './goals.ts';
import { operatingDay, recordBusinessDate, shiftBusinessDate } from './operating-day.ts';
import { isSale } from './payment-methods.ts';
import type { Order, State } from './types.ts';

const hourFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Bogota',
  hour: '2-digit',
  hourCycle: 'h23',
});
const emptyHours = () => Array<number>(24).fill(0);
const weekday = (day: string) => new Date(day + 'T12:00:00Z').getUTCDay();
const sum = (list: number[]) => list.reduce((total, n) => total + n, 0);

export interface TodayCups {
  days: Record<string, number[]>;
  weeklyGoals: { id: string; from: string; to: string; cups: number; actualCups: number }[];
}

export function saleCups(order: Order, sizeCups: Map<string, number>) {
  return order.lines.reduce(
    (total, line) => total + line.quantity * (line.recipe?.cups ?? sizeCups.get(line.sizeId) ?? 0),
    0,
  );
}

export function saleHour(at: string) {
  return Number(hourFormatter.format(new Date(at)));
}

function dailySales(state: State, at: string, today: string) {
  const now = Date.parse(at);
  const days = new Map<string, { hours: number[]; amount: number; tickets: number }>();
  const sizeCups = new Map(state.sizes.map((size) => [size.id, size.cups]));
  const onDay = (day: string) => {
    const entry = days.get(day) ?? { hours: emptyHours(), amount: 0, tickets: 0 };
    days.set(day, entry);
    return entry;
  };
  for (const shift of state.shifts) {
    if (!shift.openedAt || !(Date.parse(shift.openedAt) <= now)) continue;
    const day = shiftBusinessDate(state, shift);
    if (day <= today) onDay(day);
  }
  for (const order of state.orders) {
    if (!isSale(order) || !(Date.parse(order.paidAt!) <= now)) continue;
    const day = recordBusinessDate(state, order);
    if (day > today) continue;
    const entry = onDay(day);
    entry.hours[saleHour(order.paidAt!)] += saleCups(order, sizeCups);
    entry.amount += order.total;
    entry.tickets++;
  }
  // Vista compacta del empleado: vasos ya sumados de los pedidos que no viajan. No trae montos;
  // la vista de admin siempre lee los pedidos completos.
  for (const { day, hours } of state.staffHistory?.saleCups ?? []) {
    if (day > today) continue;
    const entry = onDay(day);
    hours.forEach((cups, hour) => (entry.hours[hour] += cups));
  }
  return days;
}

export function todayData(state: State, at: string, admin = false) {
  const day = operatingDay(state.settings[0], at);
  const sales = dailySales(state, at, day);
  const occurrences = goalOccurrences(state.goals, day, addDays(day, 7));
  const cups: TodayCups = { days: {}, weeklyGoals: [] };
  const samples = Array<number>(7).fill(0);
  for (const [date, { hours }] of [...sales].sort(([a], [b]) => b.localeCompare(a))) {
    if (samples[weekday(date)]++ < 5) cups.days[date] = hours;
  }
  cups.weeklyGoals = occurrences
    .filter((goal) => goal.period === 'week' && goal.cups > 0)
    .map(({ id, from, to, cups }) => ({
      id,
      from,
      to,
      cups,
      actualCups: [...sales].reduce(
        (total, [date, { hours }]) => total + (date >= from && date <= to ? sum(hours) : 0),
        0,
      ),
    }));
  if (!admin) return { cups };
  const today = sales.get(day);
  const monthlyGoal = occurrences
    .filter((goal) => goal.period === 'month' && goal.amount > 0 && goal.from <= day && day <= goal.to)
    .sort((a, b) => b.from.localeCompare(a.from))[0];
  const monthAmount = (from: string, to: string) =>
    [...sales].reduce((total, [date, { amount }]) => total + (date >= from && date <= to ? amount : 0), 0);
  return {
    cups,
    money: {
      sales: today?.amount ?? 0,
      ticket: today?.tickets ? today.amount / today.tickets : 0,
      month: monthAmount(periodStart(day, 'month'), day),
      monthlyGoal: monthlyGoal && {
        amount: monthlyGoal.amount,
        actual: monthAmount(monthlyGoal.from, monthlyGoal.to),
      },
    },
  };
}

export function displayTodayCups(cups: TodayCups, day: string) {
  const current = cups.days[day] ?? emptyHours();
  const weekStart = periodStart(day, 'week');
  const previous = Object.entries(cups.days)
    .filter(([date]) => date < day && weekday(date) === weekday(day))
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 4);
  const goal = cups.weeklyGoals
    .filter(({ from, to }) => from <= day && day <= to)
    .sort((a, b) => b.from.localeCompare(a.from))[0];
  return {
    count: sum(current),
    weekCount: Object.entries(cups.days).reduce(
      (total, [date, hours]) => total + (date >= weekStart && date <= day ? sum(hours) : 0),
      0,
    ),
    series: [{ day, hours: current }, ...previous.map(([day, hours]) => ({ day, hours }))],
    goal,
  };
}

// The server projection already includes confirmed sales. Replay only local changes to orders.
export function updateTodayCups(before: State, after: State) {
  const cups = after.todayCups;
  if (!cups) return;
  const sizes = new Map(after.sizes.map((size) => [size.id, size.cups]));
  const beforeOrders = new Map(before.orders.map((order) => [order.id, order]));
  const add = (state: State, order: Order | undefined, direction: number) => {
    if (!order || !isSale(order)) return;
    const day = recordBusinessDate(state, order);
    const hours = (cups.days[day] ??= emptyHours());
    const delta = direction * saleCups(order, sizes);
    hours[saleHour(order.paidAt!)] += delta;
    for (const goal of cups.weeklyGoals) {
      if (day >= goal.from && day <= goal.to) goal.actualCups += delta;
    }
  };
  for (const order of after.orders) {
    const prior = beforeOrders.get(order.id);
    if (prior?.status === order.status && prior?.paidAt === order.paidAt && prior?.version === order.version)
      continue;
    add(before, prior, -1);
    add(after, order, 1);
  }
}
