import { kindLabels, rangeLabel, timeLabel, type ShiftKind } from './payroll-plan.ts';

/**
 * Cruza los turnos programados con las aperturas de caja para proponer la liquidación.
 * Funciones puras: `payroll.ts` les pasa lo programado, las cajas y las personas.
 */
export type ShiftStatus = 'ok' | 'cover' | 'missing' | 'extra' | 'unverified' | 'future' | 'now';
export interface LineShift {
  kind?: ShiftKind;
  status: ShiftStatus;
  /** Lo programado, p. ej. «Mañana · 1 – 5 pm» o «No estaba programado». */
  plan: string;
  /** Lo que pasó, p. ej. «Abrió 12:58 pm · cerró 5:02 pm» o «Lo cubrió Ana». */
  text: string;
  /** Valor sugerido para este turno; cero si no se trabajó. */
  amount: number;
}
export interface PlannedShift {
  personId: string;
  name: string;
  date: string;
  kind?: ShiftKind;
  start: number;
  end: number;
  amount: number;
  plan: string;
}
export interface WorkedRegister {
  personId: string;
  date: string;
  start: number;
  end: number;
  open: boolean;
}
export interface MatchedDay {
  personId: string;
  name: string;
  date: string;
  shifts: LineShift[];
}

export const statusLabels: Record<ShiftStatus, string> = {
  ok: 'Como se programó',
  cover: 'Cubrió',
  missing: 'Sin apertura',
  extra: 'Extra',
  unverified: 'Programado',
  future: 'Programado',
  now: 'En turno',
};
const reviewStatuses: ShiftStatus[] = ['cover', 'missing', 'extra'];
export const needsReview = (line: { shifts?: LineShift[] }) =>
  !!line.shifts?.some((shift) => reviewStatuses.includes(shift.status));
export const stillRunning = (line: { shifts?: LineShift[] }) =>
  !!line.shifts?.some((shift) => shift.status === 'future' || shift.status === 'now');

const hour = 3600000;
/** Hora de Colombia (sin horario de verano) de un instante en milisegundos. */
export function localTime(ms: number) {
  return timeLabel(new Date(ms - 5 * hour).toISOString().slice(11, 16));
}
export const dayStart = (date: string) => Date.parse(date + 'T00:00:00-05:00');
export const planLabel = (kind: ShiftKind, start: string, end: string) =>
  kindLabels[kind] + ' · ' + rangeLabel({ start, end });

function registerText(register: WorkedRegister) {
  return (
    'Abrió ' +
    localTime(register.start) +
    (register.open ? ' · en turno' : ' · cerró ' + localTime(register.end))
  );
}
const overlap = (register: WorkedRegister, shift: PlannedShift) =>
  Math.max(0, Math.min(register.end, shift.end) - Math.max(register.start, shift.start));
const firstName = (name: string) => name.split(' ')[0];

export function matchShifts(input: {
  planned: PlannedShift[];
  registers: WorkedRegister[];
  /** Personas que abren caja: de ellas se puede saber si trabajaron. */
  canOpen: Set<string>;
  /** Personas de la nómina (las que pueden recibir pago). */
  payable: Map<string, string>;
  /** Nombres de todos, también administradores que cubren. */
  names: Map<string, string>;
  now: number;
  extra: (register: WorkedRegister) => { kind?: ShiftKind; amount: number; plan: string };
}): MatchedDay[] {
  const days = new Map<string, MatchedDay & { starts: number[] }>();
  const add = (personId: string, name: string, date: string, shift: LineShift, start: number) => {
    const key = personId + ':' + date;
    const day = days.get(key) ?? { personId, name, date, shifts: [], starts: [] };
    const position = day.starts.filter((value) => value <= start).length;
    day.shifts.splice(position, 0, shift);
    day.starts.splice(position, 0, start);
    days.set(key, day);
  };
  const used = new Set<WorkedRegister>();
  for (const shift of input.planned.toSorted((a, b) => a.start - b.start)) {
    const base = { kind: shift.kind, plan: shift.plan };
    const own = input.registers
      .filter((register) => register.personId === shift.personId && overlap(register, shift) > 0)
      .toSorted((a, b) => overlap(b, shift) - overlap(a, shift));
    own.forEach((register) => used.add(register));
    if (shift.end > input.now) {
      const running = own.find((register) => register.open);
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: running ? 'now' : 'future',
          text: running ? registerText(running) : 'Todavía no pasa',
          amount: shift.amount,
        },
        shift.start,
      );
      continue;
    }
    if (own.length) {
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: 'ok',
          text: registerText(own[0]),
          amount: shift.amount,
        },
        shift.start,
      );
      continue;
    }
    if (!input.canOpen.has(shift.personId)) {
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: 'unverified',
          text: 'No abre caja: se toma lo programado',
          amount: shift.amount,
        },
        shift.start,
      );
      continue;
    }
    const cover = input.registers
      .filter(
        (register) =>
          register.personId !== shift.personId && overlap(register, shift) * 2 >= shift.end - shift.start,
      )
      .toSorted((a, b) => overlap(b, shift) - overlap(a, shift))[0];
    if (cover) {
      used.add(cover);
      const coverName = input.names.get(cover.personId) ?? 'otra persona';
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: 'missing',
          text: 'Lo cubrió ' + coverName,
          amount: 0,
        },
        shift.start,
      );
      const payableName = input.payable.get(cover.personId);
      if (payableName)
        add(
          cover.personId,
          payableName,
          shift.date,
          {
            kind: shift.kind,
            status: 'cover',
            plan: 'No le tocaba',
            text: 'Cubrió a ' + firstName(shift.name) + ' · ' + registerText(cover).toLowerCase(),
            amount: shift.amount,
          },
          shift.start,
        );
      continue;
    }
    const anyone = input.registers.some((register) => overlap(register, shift) > 0);
    add(
      shift.personId,
      shift.name,
      shift.date,
      {
        ...base,
        status: 'missing',
        text: anyone ? 'Otra persona abrió solo parte del turno' : 'No se abrió la caja',
        amount: 0,
      },
      shift.start,
    );
  }
  for (const register of input.registers) {
    const name = input.payable.get(register.personId);
    if (used.has(register) || !name) continue;
    const extra = input.extra(register);
    add(
      register.personId,
      name,
      register.date,
      {
        kind: extra.kind,
        status: 'extra',
        plan: extra.plan,
        text: registerText(register),
        amount: extra.amount,
      },
      register.start,
    );
  }
  return [...days.values()]
    .map(({ starts: _starts, ...day }) => day)
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'es'));
}
