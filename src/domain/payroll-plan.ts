import { addDays, periodStart } from './business-date.ts';
import { assert } from './engine.ts';
import type { Payroll, PayrollPerson } from './payroll.ts';

/** Turnos de la programación semanal: la mañana abre el local y la noche lo cierra. */
export type ShiftKind = 'morning' | 'night';
export interface ShiftSlot {
  start: string;
  end: string;
  amount: number;
}
/** Horario y valor de siempre de cada turno, de lunes (0) a domingo (6). */
export interface ShiftTemplate {
  morning: ShiftSlot[];
  night: ShiftSlot[];
}
export interface PlanShift {
  personId: string;
  name: string;
  kind: ShiftKind;
  start: string;
  end: string;
  /** Valor del turno al publicar la semana; los cambios de valores posteriores no lo alteran. */
  amount: number;
}
export interface PlanDay {
  date: string;
  closed: boolean;
  reason: string;
  shifts: PlanShift[];
}
export interface PayrollWeek {
  week: string;
  days: PlanDay[];
  version: number;
  publishedAt: string;
  publishedBy: string;
  /** Días que cambiaron para cada persona en la última publicación. */
  changed: { personId: string; date: string }[];
}
/** Turno que se edita antes de publicar: todavía puede no tener persona. */
export type DraftShift = Omit<PlanShift, 'name' | 'amount'>;
export interface DraftDay {
  date: string;
  closed: boolean;
  reason: string;
  shifts: DraftShift[];
}

export const shiftKinds = ['morning', 'night'] as const;
export const kindLabels: Record<ShiftKind, string> = { morning: 'Mañana', night: 'Noche' };
export const personPalette = [
  '#0f7d76',
  '#c2255c',
  '#6741b8',
  '#c85a1e',
  '#2f7d32',
  '#1f6fb2',
  '#8d5a3b',
  '#9a6b00',
];
export const maxShiftsPerDay = 6;
export const reasonLimit = 24;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export function clock(total: number) {
  const value = ((Math.round(total) % 1440) + 1440) % 1440;
  return String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(value % 60).padStart(2, '0');
}
/** Inicio y fin en minutos desde la medianoche del día; el fin pasa de 1440 si el turno cruza la medianoche. */
export function shiftSpan(shift: Pick<DraftShift, 'start' | 'end'>): [number, number] {
  const start = minutes(shift.start);
  const end = minutes(shift.end);
  return [start, end <= start ? end + 1440 : end];
}
export function timeLabel(time: string) {
  const value = minutes(time);
  const hour = Math.floor(value / 60);
  const minute = value % 60;
  return (
    (hour % 12 || 12) + (minute ? ':' + String(minute).padStart(2, '0') : '') + (hour < 12 ? ' am' : ' pm')
  );
}
export function rangeLabel(shift: Pick<DraftShift, 'start' | 'end'>) {
  const start = timeLabel(shift.start);
  const end = timeLabel(shift.end);
  return start.slice(-2) === end.slice(-2) ? start.slice(0, -3) + ' – ' + end : start + ' – ' + end;
}

export const weekdayIndex = (date: string) => (new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7;
export const weekDates = (week: string) => Array.from({ length: 7 }, (_, index) => addDays(week, index));

export function defaultTemplate(rates: number[]): ShiftTemplate {
  return {
    morning: rates.map(() => ({ start: '13:00', end: '17:00', amount: 30000 })),
    night: rates.map((amount, index) => ({ start: '16:30', end: index >= 4 ? '01:30' : '00:30', amount })),
  };
}
export const shiftTemplate = (payroll: Payroll) => payroll.template ?? defaultTemplate(payroll.rates);
export const templateSlot = (template: ShiftTemplate, kind: ShiftKind, date: string) =>
  template[kind][weekdayIndex(date)];

export const publishedWeek = (payroll: Payroll, week: string) =>
  payroll.weeks?.find((entry) => entry.week === week);
export const publishedDay = (payroll: Payroll, date: string) =>
  publishedWeek(payroll, periodStart(date, 'week'))?.days.find((day) => day.date === date);

/**
 * Valor de cada turno. Si el turno ya estaba publicado con el mismo tipo y horas conserva su valor,
 * aunque después cambie la configuración; los turnos nuevos o con otras horas toman el valor vigente.
 */
export function shiftAmounts(
  date: string,
  shifts: Pick<DraftShift, 'personId' | 'kind' | 'start' | 'end'>[],
  template: ShiftTemplate,
  previous?: PlanDay,
) {
  const left = [...(previous?.shifts ?? [])];
  const same = (old: PlanShift, shift: (typeof shifts)[number]) =>
    old.kind === shift.kind && old.start === shift.start && old.end === shift.end;
  const amounts: (number | undefined)[] = shifts.map(() => undefined);
  const take = (index: number, match: (old: PlanShift) => boolean) => {
    const found = left.findIndex(match);
    if (found >= 0) amounts[index] = left.splice(found, 1)[0].amount;
  };
  // Primero los turnos que siguen iguales con la misma persona; después los reemplazos de persona.
  shifts.forEach((shift, index) => take(index, (old) => same(old, shift) && old.personId === shift.personId));
  shifts.forEach((shift, index) => {
    if (amounts[index] === undefined) take(index, (old) => same(old, shift));
  });
  return shifts.map((shift, index) => amounts[index] ?? templateSlot(template, shift.kind, date).amount);
}

/** Días vecinos ya publicados: el domingo anterior y el lunes siguiente, para revisar cruces entre semanas. */
export interface WeekNeighbors {
  before?: Pick<PlanDay, 'date' | 'shifts'>;
  after?: Pick<PlanDay, 'date' | 'shifts'>;
}
export const weekNeighbors = (payroll: Payroll, week: string): WeekNeighbors => ({
  before: publishedDay(payroll, addDays(week, -1)),
  after: publishedDay(payroll, addDays(week, 7)),
});

/** Turnos de una misma persona que se cruzan, también entre días seguidos (la noche que pasa de medianoche). */
export function crossings(
  days: Pick<DraftDay, 'date' | 'closed' | 'shifts'>[],
  week: string,
  neighbors: WeekNeighbors = {},
) {
  const spans: { personId: string; date: string; from: number; to: number }[] = [];
  const add = (date: string, shifts: Pick<DraftShift, 'personId' | 'start' | 'end'>[]) => {
    const offset = Math.round((Date.parse(date + 'T12:00:00Z') - Date.parse(week + 'T12:00:00Z')) / 60000);
    for (const shift of shifts) {
      if (!shift.personId) continue;
      const [from, to] = shiftSpan(shift);
      spans.push({ personId: shift.personId, date, from: offset + from, to: offset + to });
    }
  };
  if (neighbors.before) add(neighbors.before.date, neighbors.before.shifts);
  for (const day of days) if (!day.closed) add(day.date, day.shifts);
  if (neighbors.after) add(neighbors.after.date, neighbors.after.shifts);
  const found: { personId: string; first: string; second: string }[] = [];
  spans.forEach((span, index) =>
    spans.slice(index + 1).forEach((other) => {
      if (span.personId !== other.personId || Math.min(span.to, other.to) <= Math.max(span.from, other.from))
        return;
      const [first, second] = [span.date, other.date].toSorted();
      if (
        !found.some(
          (item) => item.personId === span.personId && item.first === first && item.second === second,
        )
      )
        found.push({ personId: span.personId, first, second });
    }),
  );
  return found;
}
export function crossingText(name: string, first: string, second: string) {
  return first === second
    ? name + ' tiene dos turnos que se cruzan el ' + dayName(first) + '.'
    : name + ' tiene turnos que se cruzan entre el ' + dayName(first) + ' y el ' + dayName(second) + '.';
}

function readTime(value: unknown, label: string) {
  assert(
    typeof value === 'string' && TIME.test(value) && minutes(value) % 15 === 0,
    label + ': usa una hora válida, en pasos de 15 minutos.',
  );
  return value;
}
function readHours(start: unknown, end: unknown, label: string) {
  const shift = { start: readTime(start, label), end: readTime(end, label) };
  const [from, to] = shiftSpan(shift);
  assert(to - from >= 60 && to - from <= 14 * 60, label + ': un turno dura entre 1 y 14 horas.');
  return shift;
}

export function readTemplate(value: unknown): ShiftTemplate {
  assert(value && typeof value === 'object', 'Revisa los horarios y valores.');
  const raw = value as Record<string, unknown>;
  const read = (kind: ShiftKind) => {
    const days = raw[kind];
    assert(Array.isArray(days) && days.length === 7, 'Configura los siete días de cada turno.');
    return days.map((day: Record<string, unknown>, index) => {
      assert(day && typeof day === 'object', 'Revisa los horarios y valores.');
      const label =
        kindLabels[kind] +
        ' del ' +
        ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'][index];
      const amount = day.amount;
      assert(
        typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0 && amount <= 10_000_000,
        label + ': escribe un valor en pesos.',
      );
      return { ...readHours(day.start, day.end, label), amount };
    });
  };
  return { morning: read('morning'), night: read('night') };
}

/** Valida una semana completa antes de publicarla. Los valores salen de la configuración, nunca del cliente. */
export function readWeek(
  value: unknown,
  week: string,
  people: Map<string, PayrollPerson>,
  template: ShiftTemplate,
  previous?: PayrollWeek,
  neighbors: WeekNeighbors = {},
): PlanDay[] {
  const dates = weekDates(week);
  assert(Array.isArray(value) && value.length === 7, 'Envía los siete días de la semana.');
  const days = value.map((raw: Record<string, unknown>, index): PlanDay => {
    assert(raw && typeof raw === 'object' && raw.date === dates[index], 'Revisa los días de la semana.');
    const date = dates[index];
    assert(typeof raw.closed === 'boolean', 'Indica si el local abre cada día.');
    const reason = raw.reason ?? '';
    assert(
      typeof reason === 'string' && reason.trim().length <= reasonLimit,
      'El motivo admite hasta ' + reasonLimit + ' caracteres.',
    );
    assert(Array.isArray(raw.shifts) && raw.shifts.length <= maxShiftsPerDay, 'Revisa los turnos del día.');
    const previousDay = previous?.days.find((day) => day.date === date);
    const before = previousDay?.shifts ?? [];
    const read = raw.closed
      ? []
      : raw.shifts.map((item: Record<string, unknown>): Omit<PlanShift, 'amount'> => {
          assert(item && typeof item === 'object', 'Revisa los turnos del día.');
          const kind = item.kind;
          assert(kind === 'morning' || kind === 'night', 'Elige mañana o noche en cada turno.');
          const personId = item.personId;
          assert(
            typeof personId === 'string' && personId,
            'Asigna una persona a cada turno antes de publicar.',
          );
          const person = people.get(personId);
          const kept = before.find((shift) => shift.personId === personId);
          assert(person?.active || kept, 'Una persona de la semana ya no está disponible.');
          return {
            personId,
            name: person?.name ?? kept!.name,
            kind,
            ...readHours(item.start, item.end, 'Turno del ' + date),
          };
        });
    assert(raw.closed || read.length, 'Cada día abierto necesita al menos un turno.');
    const amounts = shiftAmounts(date, read, template, previousDay);
    const shifts = read.map((shift, position): PlanShift => ({ ...shift, amount: amounts[position] }));
    return {
      date,
      closed: raw.closed,
      reason: reason.trim(),
      shifts: shifts.toSorted((a, b) => shiftSpan(a)[0] - shiftSpan(b)[0]),
    };
  });
  const names = new Map(
    [neighbors.before, ...days, neighbors.after].flatMap(
      (day) => day?.shifts.map((shift) => [shift.personId, shift.name] as const) ?? [],
    ),
  );
  const crossed = crossings(days, week, neighbors)[0];
  assert(
    !crossed,
    crossed && crossingText(names.get(crossed.personId) ?? 'Una persona', crossed.first, crossed.second),
  );
  return days;
}

const signature = (day: PlanDay | undefined, personId: string) =>
  JSON.stringify(
    day?.closed
      ? 'closed'
      : (day?.shifts ?? [])
          .filter((shift) => shift.personId === personId)
          .map((shift) => [shift.kind, shift.start, shift.end]),
  );

/** Días que cambiaron para cada persona entre dos publicaciones de la misma semana. */
export function weekChanges(before: PlanDay[] | undefined, after: PlanDay[]) {
  if (!before) return [];
  const people = new Set([...before, ...after].flatMap((day) => day.shifts.map((shift) => shift.personId)));
  return [...people].flatMap((personId) =>
    after
      .filter((day) => {
        const old = before.find((item) => item.date === day.date);
        const worked = (entry?: PlanDay) => !!entry?.shifts.some((shift) => shift.personId === personId);
        return (worked(old) || worked(day)) && signature(old, personId) !== signature(day, personId);
      })
      .map((day) => ({ personId, date: day.date })),
  );
}

/** Da a cada persona nueva un color libre de la paleta, sin cambiar los que ya existen. */
export function assignColors(colors: Record<string, string>, personIds: string[]) {
  const next = { ...colors };
  for (const personId of personIds) {
    if (next[personId]) continue;
    const used = new Set(Object.values(next));
    next[personId] =
      personPalette.find((color) => !used.has(color)) ??
      personPalette[Object.keys(next).length % personPalette.length];
  }
  return next;
}

export interface PlanWarning {
  date: string;
  text: string;
  blocking: boolean;
}
const weekdayNames = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
export const dayName = (date: string) => weekdayNames[weekdayIndex(date)] + ' ' + Number(date.slice(8));

/** Avisos de la programación: turnos sin persona, cruces de una misma persona y horas sin nadie. */
export function planWarnings(
  days: DraftDay[],
  names: Map<string, string>,
  neighbors: WeekNeighbors = {},
): PlanWarning[] {
  const warnings: PlanWarning[] = [];
  const inside = new Set(days.map((day) => day.date));
  const crossed = crossings(days, days[0]?.date ?? '', neighbors);
  for (const day of days) {
    if (day.closed) continue;
    const when = 'el ' + dayName(day.date);
    if (!day.shifts.length) {
      warnings.push({ date: day.date, text: 'No hay turnos ' + when + '.', blocking: true });
      continue;
    }
    const missing = day.shifts.filter((shift) => !shift.personId).length;
    if (missing)
      warnings.push({
        date: day.date,
        text:
          missing === 1
            ? 'Falta asignar un turno ' + when + '.'
            : 'Faltan ' + missing + ' turnos ' + when + '.',
        blocking: true,
      });
    for (const item of crossed.filter(
      (item) => (inside.has(item.second) ? item.second : item.first) === day.date,
    ))
      warnings.push({
        date: day.date,
        text: crossingText(names.get(item.personId) ?? 'Una persona', item.first, item.second),
        blocking: true,
      });
    const merged: [number, number][] = [];
    for (const [start, end] of day.shifts.map(shiftSpan).toSorted((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    for (let index = 1; index < merged.length; index++)
      warnings.push({
        date: day.date,
        text:
          'El ' +
          dayName(day.date) +
          ' el local queda sin nadie de ' +
          timeLabel(clock(merged[index - 1][1])) +
          ' a ' +
          timeLabel(clock(merged[index][0])) +
          '.',
        blocking: false,
      });
  }
  return warnings;
}

/** Semana que se puede editar: la publicada, o la rotación de siempre vacía si todavía no existe. */
export function draftFromWeek(week: string, published?: PayrollWeek): DraftDay[] {
  return weekDates(week).map((date) => {
    const day = published?.days.find((item) => item.date === date);
    return {
      date,
      closed: day?.closed ?? false,
      reason: day?.reason ?? '',
      shifts: (day?.shifts ?? []).map(({ personId, kind, start, end }) => ({ personId, kind, start, end })),
    };
  });
}

/** Copia los turnos de otra semana a las mismas fechas de la semana destino. */
export function copyWeek(source: DraftDay[], week: string): DraftDay[] {
  return weekDates(week).map((date, index) => ({
    ...structuredClone(source[index]),
    date,
  }));
}

export interface OwnWeek {
  week: string;
  publishedAt: string;
  days: { date: string; closed: boolean; reason: string; shifts: Omit<PlanShift, 'amount'>[] }[];
  changed: string[];
  colors: Record<string, string>;
}

/** Semanas publicadas que ve un empleado: la actual y la siguiente, sin valores. */
export function ownWeeks(payroll: Payroll, personId: string, today: string): OwnWeek[] {
  const current = periodStart(today, 'week');
  return (payroll.weeks ?? [])
    .filter((entry) => entry.week >= current && entry.week <= addDays(current, 7))
    .toSorted((a, b) => a.week.localeCompare(b.week))
    .map((entry) => {
      const people = new Set(entry.days.flatMap((day) => day.shifts.map((shift) => shift.personId)));
      return {
        week: entry.week,
        publishedAt: entry.publishedAt,
        days: entry.days.map(({ date, closed, reason, shifts }) => ({
          date,
          closed,
          reason,
          shifts: shifts.map(({ amount: _amount, ...shift }) => shift),
        })),
        changed: entry.changed.filter((item) => item.personId === personId).map((item) => item.date),
        colors: Object.fromEntries(Object.entries(payroll.colors ?? {}).filter(([id]) => people.has(id))),
      };
    });
}
