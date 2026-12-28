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
): PlanDay[] {
  const dates = weekDates(week);
  assert(Array.isArray(value) && value.length === 7, 'Envía los siete días de la semana.');
  return value.map((raw: Record<string, unknown>, index): PlanDay => {
    assert(raw && typeof raw === 'object' && raw.date === dates[index], 'Revisa los días de la semana.');
    const date = dates[index];
    assert(typeof raw.closed === 'boolean', 'Indica si el local abre cada día.');
    const reason = raw.reason ?? '';
    assert(
      typeof reason === 'string' && reason.trim().length <= reasonLimit,
      'El motivo admite hasta ' + reasonLimit + ' caracteres.',
    );
    assert(Array.isArray(raw.shifts) && raw.shifts.length <= maxShiftsPerDay, 'Revisa los turnos del día.');
    const before = previous?.days.find((day) => day.date === date)?.shifts ?? [];
    const shifts = raw.closed
      ? []
      : raw.shifts.map((item: Record<string, unknown>): PlanShift => {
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
            amount: templateSlot(template, kind, date).amount,
          };
        });
    assert(raw.closed || shifts.length, 'Cada día abierto necesita al menos un turno.');
    for (const [index, shift] of shifts.entries())
      for (const other of shifts.slice(index + 1)) {
        const [a, b] = shiftSpan(shift);
        const [c, d] = shiftSpan(other);
        assert(
          shift.personId !== other.personId || Math.min(b, d) <= Math.max(a, c),
          shift.name + ' tiene dos turnos que se cruzan el ' + date + '.',
        );
      }
    return {
      date,
      closed: raw.closed,
      reason: reason.trim(),
      shifts: shifts.toSorted((a, b) => shiftSpan(a)[0] - shiftSpan(b)[0]),
    };
  });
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
export function planWarnings(days: DraftDay[], names: Map<string, string>): PlanWarning[] {
  const warnings: PlanWarning[] = [];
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
    const crossed = new Set<string>();
    day.shifts.forEach((shift, index) =>
      day.shifts.slice(index + 1).forEach((other) => {
        const [a, b] = shiftSpan(shift);
        const [c, d] = shiftSpan(other);
        if (shift.personId && shift.personId === other.personId && Math.min(b, d) > Math.max(a, c))
          crossed.add(shift.personId);
      }),
    );
    for (const personId of crossed)
      warnings.push({
        date: day.date,
        text: (names.get(personId) ?? 'Una persona') + ' tiene dos turnos que se cruzan ' + when + '.',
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

/** Semanas publicadas que ve un empleado: la anterior, la actual y la siguiente, sin valores. */
export function ownWeeks(payroll: Payroll, personId: string, today: string): OwnWeek[] {
  const current = periodStart(today, 'week');
  return (payroll.weeks ?? [])
    .filter((entry) => entry.week >= addDays(current, -7) && entry.week <= addDays(current, 7))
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
