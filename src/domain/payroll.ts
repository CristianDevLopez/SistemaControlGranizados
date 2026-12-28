import { addDays, businessDay, periodStart, rangeError } from './business-date.ts';
import { assert, eventId, id, money } from './engine.ts';
import {
  assignColors,
  ownWeeks,
  publishedDay,
  publishedWeek,
  readTemplate,
  readWeek,
  shiftTemplate,
  weekChanges,
  weekNeighbors,
  type OwnWeek,
  type PayrollWeek,
  type ShiftTemplate,
} from './payroll-plan.ts';
import { profitSource } from './profit-distributions.ts';
import type { Actor, Command, Expense, Profile, State } from './types.ts';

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
export interface OwnPayrollSchedule {
  personId: string;
  days: Pick<ScheduleDay, 'date' | 'scheduled' | 'changed'>[];
  weeks?: OwnWeek[];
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
    const previous = new Map(entry?.lines.map((day) => [payrollKey(day.personId, day.date), day]));
    const seen = new Set<string>();
    const lines = p.lines.map((raw): PayrollLine => {
      assert(raw && typeof raw === 'object', 'Revisa los días de la liquidación.');
      const personId = id(raw.personId);
      const date = payrollDate(raw.date);
      const key = payrollKey(personId, date);
      const person = people.get(personId);
      const old = previous.get(key);
      assert(person || old, 'La persona no está disponible para la liquidación.');
      assert(person?.active || old || assigned.has(key), 'Selecciona una persona activa o programada.');
      assert(!seen.has(key), 'No repitas una persona en el mismo día.');
      seen.add(key);
      const day = readDay(
        raw,
        from,
        to,
        old?.defaultAmount ?? assigned.get(key)?.amount ?? payrollRate(state, date),
        submit,
      );
      if (submit && day.worked) assert(!unavailable.has(key), 'Uno de los días ya está en otro pago.');
      return { ...day, personId, name: person?.name ?? old!.name };
    });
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
    const days = lines.map(({ personId: _person, name: _name, ...day }) => day);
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
