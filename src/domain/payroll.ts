import { addDays, businessDay, periodStart, rangeError } from './business-date.ts';
import { assert, eventId, id, money } from './engine.ts';
import {
  assignColors,
  ownWeeks,
  publishedDay,
  minutes,
  publishedWeek,
  readTemplate,
  readWeek,
  shiftKinds,
  shiftSpan,
  shiftTemplate,
  templateSlot,
  weekChanges,
  weekNeighbors,
  type OwnWeek,
  type PayrollWeek,
  type ShiftTemplate,
} from './payroll-plan.ts';
import { rehearsalShift } from './closing-archive.ts';
import {
  cutoffMinutes,
  operatingDay,
  plannedOpeningDate,
  shiftBusinessDate,
  shiftExpiresAt,
} from './operating-day.ts';
import {
  dayStart,
  evidenceChanged,
  evidenceSignature,
  fromEvidence,
  manualShifts,
  matchShifts,
  needsReview,
  planLabel,
  scheduledAt,
  stillRunning,
  type LineShift,
  type PlannedShift,
  type WorkedRegister,
} from './payroll-week.ts';
import { profitSource } from './profit-distributions.ts';
import type { Actor, Command, Expense, Profile, Shift, State } from './types.ts';

export const payrollCategory = 'Personal por días (apoyo)';
const payrollClassification = {
  name: payrollCategory,
  group: 'Personal',
  nature: 'Costo',
  behavior: 'Variable',
} as const;
const standardRates = [60000, 60000, 60000, 60000, 80000, 80000, 80000];

export const isPayrollCategory = (name: string) =>
  ['personal fijo (salario)', 'personal por dias (apoyo)', 'nomina'].includes(
    name
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, ''),
  );

export interface PayrollPerson {
  id: string;
  name: string;
  active: boolean;
}
interface ScheduleDay {
  personId: string;
  date: string;
  scheduled: boolean;
  changed: boolean;
  defaultAmount: number;
  by: string;
  at: string;
}
export interface PayrollDay {
  date: string;
  worked: boolean;
  amount: number;
  defaultAmount: number;
  note: string;
}
export interface PayrollLine extends PayrollDay {
  personId: string;
  name: string;
  /** Lo programado y lo que pasó en cada turno del día, para revisar la liquidación. */
  shifts?: LineShift[];
}
export interface PayrollPayment {
  liquidationId: string;
  personId: string;
  from: string;
  to: string;
  days: PayrollDay[];
}
export interface PayrollLiquidation {
  id: string;
  status: 'draft' | 'pending' | 'approved';
  from: string;
  to: string;
  source: string;
  lines: PayrollLine[];
  by: string;
  at: string;
  version: number;
  submittedAt?: string;
  paidAt?: string;
  approvedBy?: string;
  rejections: {
    by: string;
    at: string;
    reason: string;
    lines: PayrollLine[];
    source: string;
    from: string;
    to: string;
  }[];
}
export interface Payroll {
  rates: number[];
  people: PayrollPerson[];
  availability: { personId: string; active: boolean }[];
  schedule: ScheduleDay[];
  scheduleHistory: ScheduleDay[];
  liquidations: PayrollLiquidation[];
  /** Horario y valor de cada turno; sin configurar, la noche usa `rates`. */
  template?: ShiftTemplate;
  /** Semanas publicadas por turnos. Reemplazan a `schedule` en sus fechas. */
  weeks?: PayrollWeek[];
  colors?: Record<string, string>;
}
export interface OwnPayment {
  liquidationId: string;
  from: string;
  to: string;
  paidOn: string;
  total: number;
  days: { date: string; amount: number; note: string }[];
}
export interface OwnPayrollSchedule {
  personId: string;
  days: Pick<ScheduleDay, 'date' | 'scheduled' | 'changed'>[];
  weeks?: OwnWeek[];
  /** Pagos aprobados de la propia persona, del más reciente al más antiguo. */
  payments?: OwnPayment[];
}

export function payrollData(state: State): Payroll {
  return (
    state.settings[0].payroll ?? {
      rates: [...standardRates],
      people: [],
      availability: [],
      schedule: [],
      scheduleHistory: [],
      liquidations: [],
    }
  );
}

export function payrollPeople(state: State, profiles: Profile[]) {
  const payroll = payrollData(state);
  return [
    ...profiles
      .filter((person) => person.role === 'encargado' || person.role === 'apoyo')
      .map(({ id, name, active }) => ({
        id,
        name,
        active: active && (payroll.availability.find((item) => item.personId === id)?.active ?? true),
      })),
    ...payroll.people,
  ].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

export function payrollRate(state: State, date: string) {
  const weekday = new Date(date + 'T12:00:00Z').getUTCDay();
  return payrollData(state).rates[(weekday + 6) % 7];
}

export function payrollDates(from: string, to: string) {
  const days: string[] = [];
  if (rangeError({ from, to })) return days;
  for (let date = from; date <= to; date = addDays(date, 1)) days.push(date);
  return days;
}

export function payrollLineTotal(lines: PayrollDay[]) {
  return lines.reduce((sum, line) => sum + (line.worked ? line.amount : 0), 0);
}

export function payrollReviewAllowed(state: State, entry: PayrollLiquidation, actorId: string) {
  const custodian = entry.source.startsWith('cash:')
    ? state.shifts.find((shift) => 'cash:' + shift.id === entry.source)?.cashierId
    : state.locations.find((location) => location.id === entry.source)?.custodianId;
  return entry.status === 'pending' && entry.by !== actorId && custodian !== actorId;
}

export function pendingPayroll(state: State, actorId?: string) {
  return payrollData(state).liquidations.filter(
    (entry) => entry.status === 'pending' && (!actorId || payrollReviewAllowed(state, entry, actorId)),
  );
}

function payrollKey(personId: string, date: string) {
  return personId + ':' + date;
}

function unavailableDays(state: State, exceptLiquidation?: string, exceptExpense?: string) {
  const keys = new Set<string>();
  for (const expense of state.expenses) {
    if (!expense.payroll || expense.status !== 'approved' || expense.id === exceptExpense) continue;
    for (const day of expense.payroll.days)
      if (day.worked) keys.add(payrollKey(expense.payroll.personId, day.date));
  }
  for (const entry of pendingPayroll(state)) {
    if (entry.id === exceptLiquidation) continue;
    for (const day of entry.lines) if (day.worked) keys.add(payrollKey(day.personId, day.date));
  }
  return keys;
}

/**
 * Días ya decididos fuera de esta liquidación: los pagados o por aprobar con valor y los que otra
 * liquidación enviada o pagada dejó en cero. Un pago anulado deja su día libre otra vez.
 */
function decidedDays(state: State, exceptLiquidation?: string) {
  const keys = unavailableDays(state, exceptLiquidation);
  for (const entry of payrollData(state).liquidations) {
    if (entry.id === exceptLiquidation || entry.status === 'draft') continue;
    for (const day of entry.lines) if (!day.worked) keys.add(payrollKey(day.personId, day.date));
  }
  return keys;
}

/** Días programados por persona: los de semanas publicadas por turnos y, en las demás fechas, los antiguos. */
function scheduledDays(payroll: Payroll) {
  const days = new Map<string, { personId: string; date: string; amount: number }>();
  for (const day of payroll.schedule)
    if (day.scheduled && !publishedWeek(payroll, periodStart(day.date, 'week')))
      days.set(payrollKey(day.personId, day.date), {
        personId: day.personId,
        date: day.date,
        amount: day.defaultAmount,
      });
  for (const week of payroll.weeks ?? [])
    for (const day of week.days)
      for (const shift of day.shifts) {
        const key = payrollKey(shift.personId, day.date);
        const current = days.get(key);
        days.set(key, {
          personId: shift.personId,
          date: day.date,
          amount: (current?.amount ?? 0) + shift.amount,
        });
      }
  return [...days.values()];
}

export function payrollProposal(state: State, today: string) {
  const to = addDays(today, -1);
  const unavailable = unavailableDays(state);
  const pending = scheduledDays(payrollData(state))
    .filter((day) => day.date <= to && !unavailable.has(payrollKey(day.personId, day.date)))
    .map((day) => day.date)
    .sort();
  return { from: pending[0] ?? periodStart(to, 'week'), to };
}

export function scheduledPayrollLines(
  state: State,
  profiles: Profile[],
  from: string,
  to: string,
  liquidationId?: string,
) {
  const unavailable = unavailableDays(state, liquidationId);
  const people = new Map(payrollPeople(state, profiles).map(({ id, name }) => [id, name]));
  const payroll = payrollData(state);
  return scheduledDays(payroll).flatMap((day): PayrollLine[] => {
    const name =
      people.get(day.personId) ??
      publishedDay(payroll, day.date)?.shifts.find((shift) => shift.personId === day.personId)?.name;
    if (!name || day.date < from || day.date > to || unavailable.has(payrollKey(day.personId, day.date)))
      return [];
    return [
      {
        personId: day.personId,
        name,
        date: day.date,
        worked: true,
        amount: day.amount,
        defaultAmount: day.amount,
        note: '',
      },
    ];
  });
}

export function ownPayrollSchedule(state: State, actorId: string, at?: string): OwnPayrollSchedule {
  const own = state.ownPayrollSchedule;
  if (!state.settings[0].payroll && own?.personId === actorId) return own;
  const payroll = payrollData(state);
  return {
    personId: actorId,
    days: payroll.schedule
      .filter((day) => day.personId === actorId)
      .map(({ date, scheduled, changed }) => ({ date, scheduled, changed })),
    weeks: ownWeeks(payroll, actorId, businessDay(at)),
    payments: ownPayments(state, actorId),
  };
}

const paymentDate = (expense: Expense) => expense.businessDate ?? businessDay(expense.at);
function ownPayments(state: State, personId: string): OwnPayment[] {
  return state.expenses
    .filter((expense) => expense.payroll?.personId === personId && expense.status === 'approved')
    .map((expense) => ({
      liquidationId: expense.payroll!.liquidationId,
      from: expense.payroll!.from,
      to: expense.payroll!.to,
      paidOn: paymentDate(expense),
      total: expense.amount,
      days: expense
        .payroll!.days.filter((day) => day.worked)
        .map(({ date, amount, note }) => ({ date, amount, note })),
    }))
    .toSorted(
      (a, b) =>
        b.from.localeCompare(a.from) ||
        b.paidOn.localeCompare(a.paidOn) ||
        a.liquidationId.localeCompare(b.liquidationId),
    )
    .slice(0, 6);
}

/** Turnos programados entre dos fechas: los publicados y, en semanas sin publicar, los días antiguos. */
function plannedShifts(state: State, payroll: Payroll, from: string, to: string, names: Map<string, string>) {
  const planned: PlannedShift[] = [];
  for (const week of payroll.weeks ?? [])
    for (const day of week.days) {
      if (day.date < from || day.date > to) continue;
      for (const shift of day.shifts) {
        const [start, end] = shiftSpan(shift);
        planned.push({
          personId: shift.personId,
          name: names.get(shift.personId) ?? shift.name,
          date: day.date,
          kind: shift.kind,
          start: dayStart(day.date) + start * 60000,
          end: dayStart(day.date) + end * 60000,
          amount: shift.amount,
          plan: planLabel(shift.kind, shift.start, shift.end),
        });
      }
    }
  for (const day of payroll.schedule) {
    const name = names.get(day.personId);
    if (!day.scheduled || !name || day.date < from || day.date > to) continue;
    if (publishedWeek(payroll, periodStart(day.date, 'week'))) continue;
    const cutoff = cutoffMinutes(state.settings[0], day.date + 'T12:00:00-05:00') * 60000;
    planned.push({
      personId: day.personId,
      name,
      date: day.date,
      start: dayStart(day.date) + cutoff,
      end: dayStart(addDays(day.date, 1)) + cutoff,
      amount: day.defaultAmount,
      plan: 'Programado el día',
    });
  }
  return planned;
}

/** Turno extra que se sugiere por la hora de apertura: el tipo de turno que empieza más cerca, con su valor. */
export function extraSuggestion(payroll: Payroll, date: string, opened: number) {
  const template = shiftTemplate(payroll);
  const at = (opened - dayStart(date)) / 60000;
  const distance = (kind: (typeof shiftKinds)[number]) =>
    Math.abs(minutes(templateSlot(template, kind, date).start) - at);
  const kind = shiftKinds.toSorted((a, b) => distance(a) - distance(b))[0];
  return { kind, amount: templateSlot(template, kind, date).amount };
}

type Scheduled = ReturnType<typeof scheduledAt>[number];
/** Quienes abren caja (los que pueden cubrir y ser cubiertos en la liquidación). */
const openers = (profiles: Profile[]) =>
  new Set(profiles.filter((person) => person.role === 'encargado').map((person) => person.id));
/** El titular ya abrió caja en ese turno: lo que venga después es un relevo, no una cobertura. */
const alreadyWorked = (state: State, item: Scheduled, now: number) =>
  state.shifts.some(
    (other) =>
      other.cashierId === item.personId &&
      !!other.openedAt &&
      !other.cancellation &&
      ['open', 'closed', 'provisional'].includes(other.status) &&
      Date.parse(other.openedAt) < item.end &&
      (other.closedAt ? Date.parse(other.closedAt) : now) > item.start,
  );
/**
 * El turno que cubre quien abre a esa hora sin estar programado: el primero de otro que abre caja, que
 * no abrió su titular y del que queda al menos la mitad por delante (como en la liquidación). Es el
 * único que el aviso promete pagar sin nota, y la autorización queda ligada a él.
 */
function coveredShift(state: State, others: Scheduled[], at: string) {
  const now = Date.parse(at);
  return others.find(
    (item) =>
      !alreadyWorked(state, item, now) && (item.end - Math.max(now, item.start)) * 2 >= item.end - item.start,
  );
}
const approvedPlan = (item: Scheduled) => ({
  personId: item.personId,
  date: item.date,
  kind: item.kind,
  start: new Date(item.start).toISOString(),
  end: new Date(item.end).toISOString(),
  amount: item.amount ?? 0,
});

/**
 * Lo que queda anotado cuando un admin autoriza la apertura de alguien que no está programado a esa
 * hora: lo programado en ese momento (turno, titular y valor), el turno que el aviso dijo que cubre y el
 * extra que se sugería. Así la liquidación sabe si lo autorizado sigue igual. Sin semana publicada o si
 * está programado, nada. Sin personas (`profiles` vacío) no promete cubrir ningún turno.
 */
export function unscheduledApproval(
  state: State,
  cashierId: string,
  by: string,
  at: string,
  profiles: Profile[],
): Shift['unscheduledApproval'] {
  const payroll = payrollData(state);
  const planned = scheduledAt(payroll.weeks, at);
  const today = operatingDay(state.settings[0], at);
  if (!planned.length && !publishedDay(payroll, today)) return undefined;
  if (planned.some((item) => item.personId === cashierId)) return undefined;
  const opens = openers(profiles);
  const covers = coveredShift(
    state,
    planned.filter((item) => opens.has(item.personId)),
    at,
  );
  const date = plannedOpeningDate(
    planned.map((item) => item.date),
    today,
  );
  return {
    by,
    at,
    planned: planned.map(approvedPlan),
    ...(covers ? { covers: approvedPlan(covers) } : {}),
    extra: extraSuggestion(payroll, date, Date.parse(at)),
  };
}

/**
 * Lo que ve el admin al autorizar una apertura con la semana publicada: si la persona está programada
 * a esa hora y, si no, a quién le toca y si la nómina pedirá nota. Sin semana publicada no dice nada.
 * Sigue las mismas reglas que la liquidación (`matchShifts`) y nombra el mismo turno que queda anotado.
 */
export function openingContext(state: State, shift: Shift, profiles: Profile[], at: string) {
  const payroll = payrollData(state);
  const planned = scheduledAt(payroll.weeks, at);
  if (!planned.length && !publishedDay(payroll, operatingDay(state.settings[0], at))) return undefined;
  const own = planned.find((item) => item.personId === shift.cashierId);
  if (own) return 'Está programado: ' + own.plan + '.';
  const name = (personId: string) => profiles.find((person) => person.id === personId)?.name;
  const first = (personId: string) => (name(personId) ?? 'Otra persona').split(' ')[0];
  const cashier = name(shift.cashierId)?.split(' ')[0] ?? 'quien abre';
  const opens = openers(profiles);
  const others = planned.filter((item) => opens.has(item.personId));
  const unchanged = ' La programación no cambia.';
  if (!others.length)
    return (
      'No hay nadie programado a esta hora. Si autorizas, la nómina lo cuenta como turno extra sin pedir nota.' +
      unchanged
    );
  const now = Date.parse(at);
  const worked = (item: Scheduled) => alreadyWorked(state, item, now);
  const listing =
    'No está programado a esta hora: le toca a ' +
    others.map((item) => (name(item.personId) ?? 'Otra persona') + ' (' + item.plan + ')').join(' y ') +
    '.';
  const covered = coveredShift(state, others, at);
  if (covered) {
    const rest = others.filter((item) => item !== covered && !worked(item));
    return (
      listing +
      ' Si autorizas y se queda al menos la mitad del turno, la nómina le paga a ' +
      cashier +
      ' el turno de ' +
      first(covered.personId) +
      ' sin pedir nota.' +
      (rest.length
        ? ' El turno de ' + rest.map((item) => first(item.personId)).join(' y ') + ' sí pide nota.'
        : '') +
      unchanged
    );
  }
  return (
    listing +
    (others.some(worked) ? ' Es un relevo' : ' Queda menos de la mitad del turno') +
    ', así que la nómina pedirá una nota para pagarlo.' +
    unchanged
  );
}

/** Aperturas de caja de verdad (sin ensayos, solicitudes ni turnos anulados) con día operativo entre las fechas. */
function workedRegisters(state: State, from: string, to: string, now: number): WorkedRegister[] {
  return state.shifts.flatMap((shift) => {
    if (!shift.openedAt || shift.cancellation || !['open', 'closed', 'provisional'].includes(shift.status))
      return [];
    if (rehearsalShift(state, shift)) return [];
    const date = shiftBusinessDate(state, shift);
    if (date < from || date > to) return [];
    const start = Date.parse(shift.openedAt);
    const expires = Date.parse(shiftExpiresAt(state, shift));
    const open = shift.status !== 'closed' && !shift.closedAt && now < expires;
    const end = shift.closedAt ? Date.parse(shift.closedAt) : open ? now : Math.min(expires, now);
    return [
      {
        personId: shift.cashierId,
        date,
        start,
        end: Math.max(start, end),
        open,
        ...(shift.unscheduledApproval?.planned
          ? {
              approval: {
                by: shift.unscheduledApproval.by,
                planned: shift.unscheduledApproval.planned.map((item) => ({
                  ...item,
                  start: Date.parse(item.start),
                  end: Date.parse(item.end),
                })),
                ...(shift.unscheduledApproval.covers
                  ? {
                      covers: {
                        ...shift.unscheduledApproval.covers,
                        start: Date.parse(shift.unscheduledApproval.covers.start),
                        end: Date.parse(shift.unscheduledApproval.covers.end),
                      },
                    }
                  : {}),
                extra: shift.unscheduledApproval.extra,
              },
            }
          : {}),
      },
    ];
  });
}

/**
 * Propuesta de liquidación: cruza lo programado con quién abrió la caja en cada turno.
 * Deja fuera los días que ya están en otro pago o en otra liquidación por aprobar.
 */
export function weekLines(
  state: State,
  profiles: Profile[],
  from: string,
  to: string,
  at: string,
  liquidationId?: string,
): PayrollLine[] {
  const payroll = payrollData(state);
  const people = payrollPeople(state, profiles);
  const payable = new Map(people.map((person) => [person.id, person.name]));
  const names = new Map([
    ...profiles.map((person) => [person.id, person.name] as const),
    ...people.map((person) => [person.id, person.name] as const),
  ]);
  const unavailable = decidedDays(state, liquidationId);
  const now = Date.parse(at);
  return matchShifts({
    planned: plannedShifts(state, payroll, from, to, payable),
    registers: workedRegisters(state, from, to, now),
    canOpen: new Set(profiles.filter((person) => person.role === 'encargado').map((person) => person.id)),
    payable,
    names,
    now,
    extra: (register) => ({
      ...extraSuggestion(payroll, register.date, register.start),
      plan: 'No estaba programado',
    }),
  })
    .filter((day) => !unavailable.has(payrollKey(day.personId, day.date)))
    .map((day): PayrollLine => {
      const amount = day.shifts.reduce((sum, shift) => sum + shift.amount, 0);
      return {
        personId: day.personId,
        name: day.name,
        date: day.date,
        worked: amount > 0,
        amount,
        defaultAmount: amount,
        note: '',
        shifts: day.shifts,
      };
    });
}

export type WeekStatus = 'open' | 'due' | 'draft' | 'pending' | 'paid';
export interface WeekEntry {
  key: string;
  from: string;
  to: string;
  weekly: boolean;
  status: WeekStatus;
  total: number;
  liquidation?: PayrollLiquidation;
}
const weekChanged = 'La semana cambió: vuelve a abrir la liquidación para ver lo último y envíala de nuevo.';
const stillOpen = 'Espera a que termine el último turno y se cierre la caja para enviar la liquidación.';
/** Alguna caja de la semana sigue abierta (también la de un administrador que no está en la nómina). */
export const registerOpen = (state: State, from: string, to: string, at: string) =>
  workedRegisters(state, from, to, Date.parse(at)).some((register) => register.open);
const paidTotal = (state: State, liquidationId: string) =>
  state.expenses
    .filter((expense) => expense.payroll?.liquidationId === liquidationId && expense.status === 'approved')
    .reduce((sum, expense) => sum + expense.amount, 0);

/**
 * Semanas para liquidar: las liquidaciones guardadas, las semanas que terminaron con días sin pagar
 * (de las últimas ocho) y la semana en curso con su total estimado.
 */
export function payrollWeeks(state: State, profiles: Profile[], at: string): WeekEntry[] {
  const payroll = payrollData(state);
  const current = periodStart(businessDay(at), 'week');
  const entries: WeekEntry[] = payroll.liquidations.map((entry) => ({
    key: entry.id,
    from: entry.from,
    to: entry.to,
    weekly: periodStart(entry.from, 'week') === entry.from && entry.to === addDays(entry.from, 6),
    status: entry.status === 'approved' ? 'paid' : entry.status,
    total: entry.status === 'approved' ? paidTotal(state, entry.id) : payrollLineTotal(entry.lines),
    liquidation: entry,
  }));
  for (let week = addDays(current, -56); week <= current; week = addDays(week, 7)) {
    const to = addDays(week, 6);
    const saved = entries.filter((entry) => entry.weekly && entry.from === week);
    if (saved.some((entry) => entry.status !== 'paid')) continue;
    // Una semana ya pagada vuelve a salir si le quedó un día con valor sin pagar (p. ej. un turno
    // agregado después de aprobarla): los días pagados no vuelven a aparecer.
    if (saved.length && week === current) continue;
    const planned =
      !!publishedWeek(payroll, week) ||
      payroll.schedule.some((day) => day.scheduled && day.date >= week && day.date <= to);
    if (week < current && !planned) continue;
    const lines = planned ? weekLines(state, profiles, week, to, at) : [];
    if (week < current && !lines.some((line) => line.amount > 0)) continue;
    entries.push({
      key: 'week:' + week,
      from: week,
      to,
      weekly: true,
      status: week === current ? 'open' : 'due',
      total: payrollLineTotal(lines),
    });
  }
  return entries.toSorted((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/** Total pagado en nómina en un mes (por fecha de pago) y los días en que se pagó. */
export function paidInMonth(state: State, month: string) {
  const payments = state.expenses.filter(
    (expense) => expense.payroll && expense.status === 'approved' && paymentDate(expense).startsWith(month),
  );
  return {
    total: payments.reduce((sum, expense) => sum + expense.amount, 0),
    days: [...new Set(payments.map(paymentDate))].sort(),
  };
}

export function payrollAccruals(expense: Expense, fallback: string) {
  if (!expense.payroll) return [{ expense, date: fallback, note: expense.notes }];
  return expense.payroll.days
    .filter((day) => day.worked)
    .map((day) => ({
      expense: { ...expense, amount: day.amount },
      date: day.date,
      note: day.note,
    }));
}

export function payrollDate(value: unknown): string {
  assert(
    typeof value === 'string' && !rangeError({ from: value, to: value }),
    'Selecciona una fecha válida.',
  );
  return value;
}

function payrollText(value: unknown, message: string, max: number, required = true) {
  assert(typeof value === 'string' && value.trim().length <= max && (!required || value.trim()), message);
  return value.trim();
}

function readDay(
  value: Record<string, unknown>,
  from: string,
  to: string,
  defaultAmount: number,
  validateNote: boolean,
  review?: boolean,
): PayrollDay {
  const date = payrollDate(value.date);
  assert(date >= from && date <= to, 'Hay un día fuera del rango de la liquidación.');
  assert(typeof value.worked === 'boolean', 'Confirma si trabajó en cada día.');
  const amount = money(value.amount, 'Valor del día', true);
  const note = payrollText(value.note ?? '', 'La nota admite hasta 300 caracteres.', 300, false);
  if (validateNote && value.worked) {
    assert(amount > 0, 'Ingresa un valor superior a cero para cada día trabajado.');
    assert(amount === defaultAmount || note, 'Escribe una nota por cada valor distinto al sugerido.');
  }
  if (validateNote && review !== undefined) {
    assert(
      (value.worked ? amount : 0) === defaultAmount || note,
      'Escribe una nota por cada valor distinto al sugerido.',
    );
    assert(!review || note, 'Escribe una nota donde lo que pasó no coincide con lo programado.');
  }
  return { date, worked: value.worked, amount, defaultAmount, note };
}

export function correctPayrollDays(state: State, expense: Expense, value: unknown) {
  const payment = expense.payroll!;
  const available = unavailableDays(state, undefined, expense.id);
  assert(Array.isArray(value) && value.length > 0, 'Agrega al menos un día.');
  const dates = new Set<string>();
  const days = value.map((raw) => {
    assert(raw && typeof raw === 'object', 'Revisa los días del pago.');
    const previous = payment.days.find((day) => day.date === raw.date);
    const day = readDay(
      raw,
      payment.from,
      payment.to,
      previous?.defaultAmount ?? payrollRate(state, payrollDate(raw.date)),
      true,
    );
    assert(!dates.has(day.date), 'No repitas un día de trabajo.');
    dates.add(day.date);
    assert(
      !day.worked || !available.has(payrollKey(payment.personId, day.date)),
      'Uno de los días ya está en otro pago.',
    );
    return day;
  });
  assert(payrollLineTotal(days) > 0, 'Conserva al menos un día trabajado o anula el pago.');
  return days.sort((a, b) => a.date.localeCompare(b.date));
}

export function applyPayroll(
  state: State,
  command: Pick<Command, 'id' | 'payload'>,
  actor: Actor,
  at: string,
  profiles: Profile[],
) {
  assert(actor.role === 'admin', 'La nómina requiere un administrador.', 'FORBIDDEN');
  assert(actor.online, 'Conéctate para guardar la nómina.', 'ONLINE_REQUIRED');
  const payroll = (state.settings[0].payroll = payrollData(state));
  const p = command.payload;
  const people = new Map(payrollPeople(state, profiles).map((person) => [person.id, person]));
  const today = businessDay(at);

  if (p.action === 'rates') {
    assert(Array.isArray(p.rates) && p.rates.length === 7, 'Configura los siete días de la semana.');
    payroll.rates = p.rates.map((rate) => money(rate, 'Valor del día'));
    return { ref: state.settings[0].id, message: 'Valores de nómina guardados.' };
  }

  if (p.action === 'template') {
    payroll.template = readTemplate(p.template);
    payroll.rates = payroll.template.night.map((slot) => slot.amount);
    return { ref: state.settings[0].id, message: 'Horarios y valores guardados.' };
  }

  if (p.action === 'publish_week') {
    const week = payrollDate(p.week);
    assert(periodStart(week, 'week') === week, 'Selecciona el lunes de la semana.');
    const previous = publishedWeek(payroll, week);
    assert(
      p.version === (previous?.version ?? 0),
      'Otro administrador publicó esta semana. Recarga para ver sus cambios.',
    );
    const days = readWeek(
      p.days,
      week,
      people,
      shiftTemplate(payroll),
      previous,
      weekNeighbors(payroll, week),
    );
    const entry: PayrollWeek = {
      week,
      days,
      version: (previous?.version ?? 0) + 1,
      publishedAt: at,
      publishedBy: actor.id,
      changed: weekChanges(previous?.days, days),
    };
    payroll.weeks = [...(payroll.weeks ?? []).filter((item) => item.week !== week), entry].toSorted((a, b) =>
      a.week.localeCompare(b.week),
    );
    payroll.colors = assignColors(
      payroll.colors ?? {},
      days.flatMap((day) => day.shifts.map((shift) => shift.personId)),
    );
    return { ref: state.settings[0].id, message: 'Semana publicada. Cada persona ya ve su horario.' };
  }

  if (p.action === 'person') {
    const personId = p.personId === undefined ? eventId(command, 'payroll-person') : id(p.personId);
    const external = payroll.people.find((person) => person.id === personId);
    if (!p.personId || external) {
      const name = payrollText(p.name ?? external?.name, 'Escribe un nombre de hasta 100 caracteres.', 100);
      if (external) {
        external.name = name;
        if (typeof p.active === 'boolean') external.active = p.active;
      } else payroll.people.push({ id: personId, name, active: true });
    } else {
      assert(people.has(personId) && typeof p.active === 'boolean', 'Selecciona una persona y su estado.');
      const previous = payroll.availability.find((item) => item.personId === personId);
      if (previous) previous.active = p.active;
      else payroll.availability.push({ personId, active: p.active });
    }
    return { ref: personId, message: 'Persona actualizada.' };
  }

  if (p.action === 'schedule' || p.action === 'copy_week') {
    const set = (personId: string, date: string, scheduled: boolean, amount: number) => {
      const existing = payroll.schedule.find((day) => day.personId === personId && day.date === date);
      if (existing?.scheduled === scheduled) return;
      const day = { personId, date, scheduled, changed: !!existing, defaultAmount: amount, by: actor.id, at };
      if (existing) {
        payroll.scheduleHistory.push({ ...existing });
        Object.assign(existing, day);
      } else payroll.schedule.push(day);
    };
    if (p.action === 'schedule') {
      const date = payrollDate(p.date);
      const personId = id(p.personId);
      assert(typeof p.scheduled === 'boolean', 'Elige si la persona está programada.');
      assert(
        p.scheduled ? people.get(personId)?.active : people.has(personId),
        'Selecciona una persona disponible.',
      );
      set(personId, date, p.scheduled, payrollRate(state, date));
      return { ref: personId, message: 'Programación actualizada.' };
    }
    const week = payrollDate(p.week);
    assert(periodStart(week, 'week') === week, 'Selecciona el lunes de la semana.');
    const previous = addDays(week, -7);
    for (const day of payroll.schedule.filter(
      (day) => day.scheduled && day.date >= previous && day.date < week && people.get(day.personId)?.active,
    )) {
      const date = addDays(day.date, 7);
      if (!payroll.schedule.some((current) => current.personId === day.personId && current.date === date))
        set(day.personId, date, true, payrollRate(state, date));
    }
    return { ref: state.settings[0].id, message: 'Programación de la semana anterior copiada.' };
  }

  const entry = payroll.liquidations.find((item) => item.id === p.liquidationId);
  assert(p.liquidationId === undefined || entry, 'No se encontró la liquidación.');
  assert(!entry || p.version === entry.version, 'La liquidación cambió. Ábrela de nuevo.');

  if (p.action === 'save' || p.action === 'submit') {
    assert(!entry || entry.status === 'draft', 'La liquidación ya fue enviada.');
    assert(!entry || entry.by === actor.id, 'Solo quien creó el borrador puede editarlo.', 'FORBIDDEN');
    const from = payrollDate(p.from),
      to = payrollDate(p.to);
    const error = rangeError({ from, to });
    assert(!error, error);
    assert(to < today, 'La liquidación puede incluir días hasta ayer.');
    const sourceId = typeof p.source === 'string' ? p.source : '';
    const source = profitSource(state, sourceId);
    const submit = p.action === 'submit';
    if (submit) assert(source, 'Selecciona una cuenta o la caja del turno activo.');
    assert(Array.isArray(p.lines), 'Revisa los días de la liquidación.');
    const unavailable = unavailableDays(state, entry?.id);
    const assigned = new Map(scheduledDays(payroll).map((day) => [payrollKey(day.personId, day.date), day]));
    const evidence = new Map(
      weekLines(state, profiles, from, to, at, entry?.id).map((line) => [
        payrollKey(line.personId, line.date),
        line,
      ]),
    );
    const previous = new Map(entry?.lines.map((day) => [payrollKey(day.personId, day.date), day]));
    const seen = new Set<string>();
    const lines = p.lines.map((raw): PayrollLine => {
      assert(raw && typeof raw === 'object', 'Revisa los días de la liquidación.');
      const personId = id(raw.personId);
      const date = payrollDate(raw.date);
      const key = payrollKey(personId, date);
      const person = people.get(personId);
      const old = previous.get(key);
      assert(person || old || evidence.has(key), 'La persona no está disponible para la liquidación.');
      assert(
        person?.active || old || assigned.has(key) || evidence.has(key),
        'Selecciona una persona activa o programada.',
      );
      assert(!seen.has(key), 'No repitas una persona en el mismo día.');
      seen.add(key);
      const found = evidence.get(key);
      // Un día que salió de la programación y ya no está (la semana se republicó) se actualiza primero.
      if (submit && !found) assert(!fromEvidence(Array.isArray(raw.shifts) ? raw : (old ?? {})), weekChanged);
      if (submit && found) {
        // Lo que se vio al armarla debe ser lo que hay ahora (otro admin pudo republicar la semana).
        if (typeof raw.defaultAmount === 'number')
          assert(raw.defaultAmount === found.defaultAmount, weekChanged);
        if (Array.isArray(raw.shifts))
          assert(evidenceSignature(raw) === evidenceSignature(found), weekChanged);
      }
      const defaultAmount =
        found?.defaultAmount ?? old?.defaultAmount ?? assigned.get(key)?.amount ?? payrollRate(state, date);
      const shifts: LineShift[] = found?.shifts ?? old?.shifts ?? manualShifts(defaultAmount);
      const day = readDay(raw, from, to, defaultAmount, submit, needsReview({ shifts }));
      if (submit) {
        assert(!stillRunning({ shifts }), stillOpen);
        if (day.worked) assert(!unavailable.has(key), 'Uno de los días ya está en otro pago.');
      }
      return { ...day, personId, name: person?.name ?? found?.name ?? old!.name, shifts };
    });
    if (submit) {
      // Se valida la semana completa, no solo lo que llegó: un día que falta en la lista también cuenta.
      assert(![...evidence.values()].some(stillRunning) && !registerOpen(state, from, to, at), stillOpen);
      assert(
        [...evidence.keys()].every((key) => seen.has(key)),
        weekChanged,
      );
    }
    const total = payrollLineTotal(lines);
    if (submit) assert(total > 0, 'Agrega al menos un día trabajado.');
    const liquidation: PayrollLiquidation = {
      id: entry?.id ?? eventId(command, 'payroll-liquidation'),
      by: actor.id,
      at: entry?.at ?? at,
      status: submit ? 'pending' : 'draft',
      source: sourceId,
      from,
      to,
      lines,
      version: (entry?.version ?? 0) + 1,
      rejections: entry?.rejections ?? [],
      submittedAt: submit ? at : undefined,
    };
    if (entry) Object.assign(entry, liquidation);
    else payroll.liquidations.push(liquidation);
    if (submit) {
      const formatted = new Intl.NumberFormat('es-CO', {
        style: 'currency',
        currency: 'COP',
        maximumFractionDigits: 0,
      }).format(total);
      state.notifications.push({
        id: eventId(command, 'notify:payroll'),
        channel: 'gastos',
        referenceId: liquidation.id,
        text: 'Liquidación de nómina por aprobar: ' + from + '–' + to + ' · ' + formatted + '.',
        at,
        status: 'pending',
        attempts: 0,
      });
    }
    return { ref: liquidation.id, message: submit ? 'Liquidación enviada.' : 'Borrador guardado.' };
  }

  assert(entry && (p.action === 'approve' || p.action === 'reject'), 'Selecciona una acción de nómina.');
  assert(
    entry.status === 'pending' && entry.by !== actor.id,
    'La decisión requiere otro administrador.',
    'FORBIDDEN',
  );
  if (p.action === 'reject') {
    const reason = payrollText(p.reason, 'Escribe un motivo de hasta 1000 caracteres.', 1000);
    entry.rejections.push({
      by: actor.id,
      at,
      reason,
      lines: structuredClone(entry.lines),
      source: entry.source,
      from: entry.from,
      to: entry.to,
    });
    entry.status = 'draft';
    entry.version++;
    return { ref: entry.id, message: 'Liquidación devuelta a borrador.' };
  }

  assert(
    payrollReviewAllowed(state, entry, actor.id),
    'Debe aprobar otro administrador que no maneje la cuenta o caja.',
    'FORBIDDEN',
  );
  const source = profitSource(state, entry.source);
  assert(source, 'La cuenta o caja cambió. Devuelve la liquidación para actualizar el origen.');
  // Las liquidaciones armadas con la evidencia de caja (todas desde esta versión) se comparan con lo
  // que hay al aprobar: si falta un día o cambió lo que pasó, se devuelve para actualizarla.
  if (entry.lines.some((line) => line.shifts)) {
    // Días agregados o quitados, otro horario aunque la tarifa sea igual o una caja abierta.
    const fresh = weekLines(state, profiles, entry.from, entry.to, at, entry.id);
    assert(
      !fresh.some(stillRunning) && !registerOpen(state, entry.from, entry.to, at),
      'Hay una caja abierta en esa semana: espera a que se cierre para aprobar.',
    );
    assert(
      !evidenceChanged(entry.lines, fresh),
      'La semana cambió desde que se envió. Devuélvela a borrador para que se actualice.',
    );
  }
  const unavailable = unavailableDays(state, entry.id);
  assert(
    !entry.lines.some((line) => line.worked && unavailable.has(payrollKey(line.personId, line.date))),
    'Uno de los días ya está en otro pago.',
  );
  const rows = new Map<string, PayrollLine[]>();
  for (const line of entry.lines) {
    const group = rows.get(line.personId) ?? [];
    group.push(line);
    rows.set(line.personId, group);
  }
  for (const [personId, lines] of rows) {
    const amount = payrollLineTotal(lines);
    if (!amount) continue;
    const days = lines.map(({ personId: _person, name: _name, shifts: _shifts, ...day }) => day);
    state.expenses.push({
      id: eventId(command, 'payroll-payment:' + personId),
      by: entry.by,
      at,
      businessDate: today,
      cashAt: source.shift ? at : undefined,
      category: payrollCategory,
      classification: { ...payrollClassification },
      amount,
      source: source.shift ? 'cash' : 'treasury',
      shiftId: source.shift?.id,
      locationId: source.shift ? undefined : source.id,
      supplier: lines[0].name,
      notes: '',
      status: 'approved',
      approvedBy: actor.id,
      decidedAt: at,
      payroll: { liquidationId: entry.id, personId, from: entry.from, to: entry.to, days },
    });
  }
  entry.status = 'approved';
  entry.paidAt = at;
  entry.approvedBy = actor.id;
  entry.version++;
  return { ref: entry.id, message: 'Liquidación aprobada y pago registrado.' };
}

export function validatePayroll(
  state: State,
  payload: Command['payload'],
  actor: Actor,
  at: string,
  profiles: Profile[],
) {
  const candidate = {
    ...state,
    settings: [{ ...state.settings[0], payroll: structuredClone(state.settings[0].payroll) }],
    expenses: [...state.expenses],
    notifications: [...state.notifications],
  };
  applyPayroll(candidate, { id: crypto.randomUUID(), payload }, actor, at, profiles);
}
