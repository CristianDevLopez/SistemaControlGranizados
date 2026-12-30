import {
  kindLabels,
  rangeLabel,
  shiftSpan,
  timeLabel,
  type PlanShift,
  type ShiftKind,
} from './payroll-plan.ts';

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
  /** Un admin autorizó al abrir que lo hiciera alguien que no estaba programado: no pide nota. */
  approved?: true;
  /** Pide nota aunque el estado no la pida: la programación cambió después de autorizar la apertura. */
  review?: true;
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
  /** Un admin autorizó la apertura de alguien que no estaba programado a esa hora. */
  approval?: RegisterApproval;
}
export interface ApprovedShift {
  personId: string;
  date: string;
  kind?: ShiftKind;
  start: number;
  end: number;
  amount: number;
}
export interface RegisterApproval {
  /** Admin que autorizó. */
  by: string;
  /** Lo programado a esa hora cuando autorizó (inicio y fin en milisegundos). */
  planned: ApprovedShift[];
  /** El turno que el aviso dijo que cubría sin nota. */
  covers?: ApprovedShift;
  /** El turno extra que se sugería al autorizar. */
  extra: { kind?: ShiftKind; amount: number };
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
  !!line.shifts?.some((shift) => shift.review || (reviewStatuses.includes(shift.status) && !shift.approved));
export const stillRunning = (line: { shifts?: LineShift[] }) =>
  !!line.shifts?.some((shift) => shift.status === 'future' || shift.status === 'now');

/** Día agregado a mano en la liquidación: no sale de la programación ni de las aperturas. */
export const manualShifts = (amount: number): LineShift[] => [
  { status: 'extra', plan: 'No estaba programado', text: 'Agregado a mano', amount },
];
/** Día que salió de la programación y las aperturas (los agregados a mano y los antiguos no). */
export const fromEvidence = (line: { shifts?: unknown }) =>
  Array.isArray(line.shifts) &&
  line.shifts.length > 0 &&
  !(line.shifts.length === 1 && (line.shifts[0] as Partial<LineShift> | null)?.text === 'Agregado a mano');
/**
 * Lo que la evidencia dice de un día: valor sugerido y, por turno, estado, valor, horario y lo que
 * pasó. Si cambia entre lo que se vio y lo que hay (aunque la tarifa sea igual), hay que actualizar.
 */
export const evidenceSignature = (line: { defaultAmount?: unknown; shifts?: unknown }) =>
  JSON.stringify([
    line.defaultAmount,
    Array.isArray(line.shifts)
      ? line.shifts.map((shift: Partial<LineShift> | null) => [
          shift?.status,
          shift?.amount,
          shift?.kind,
          shift?.plan,
          shift?.text,
        ])
      : null,
  ]);
/** La lista que se está editando ya no coincide con la evidencia de ahora. */
export function evidenceChanged(
  lines: { personId: string; date: string; defaultAmount?: unknown; shifts?: unknown }[],
  latest: { personId: string; date: string; defaultAmount?: unknown; shifts?: unknown }[],
) {
  const key = (line: { personId: string; date: string }) => line.personId + ':' + line.date;
  const current = new Map(lines.map((line) => [key(line), line]));
  const fresh = new Set(latest.map(key));
  return (
    latest.some((line) => {
      const mine = current.get(key(line));
      return !mine || evidenceSignature(mine) !== evidenceSignature(line);
    }) || lines.some((line) => fromEvidence(line) && !fresh.has(key(line)))
  );
}

const hour = 3600000;
/** Desde cuánto antes de su turno programado una persona abre la caja sin esperar a un admin. */
export const scheduledOpeningLead = hour;
export interface ScheduledNow {
  personId: string;
  date: string;
  kind: ShiftKind;
  start: number;
  end: number;
  plan: string;
  /** Valor del turno (la programación que ve el empleado no lo trae). */
  amount?: number;
}
/**
 * Turnos de semanas publicadas que están en curso a esa hora o empiezan dentro de la próxima hora.
 * Sirve con la programación completa y con la que ve cada empleado («Mi horario»).
 */
export function scheduledAt(
  weeks:
    | {
        days: {
          date: string;
          closed?: boolean;
          shifts: (Pick<PlanShift, 'personId' | 'kind' | 'start' | 'end'> & { amount?: number })[];
        }[];
      }[]
    | undefined,
  at: string,
): ScheduledNow[] {
  const now = Date.parse(at);
  const found: ScheduledNow[] = [];
  for (const week of weeks ?? [])
    for (const day of week.days) {
      if (day.closed) continue;
      for (const shift of day.shifts) {
        const [from, to] = shiftSpan(shift);
        const start = dayStart(day.date) + from * 60000;
        const end = dayStart(day.date) + to * 60000;
        if (start - scheduledOpeningLead <= now && now < end)
          found.push({
            personId: shift.personId,
            date: day.date,
            kind: shift.kind,
            start,
            end,
            plan: planLabel(shift.kind, shift.start, shift.end),
            ...(shift.amount === undefined ? {} : { amount: shift.amount }),
          });
      }
    }
  return found.toSorted((a, b) => a.start - b.start);
}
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
const approvedText = (register: WorkedRegister, names: Map<string, string>) => {
  if (!register.approval) return '';
  const name = names.get(register.approval.by);
  return ' · autorizado por ' + (name ? firstName(name) : 'un administrador') + ' al abrir';
};
/** El turno sigue igual que cuando el admin autorizó: mismo día, titular, tipo, horario y valor. */
const samePlan = (approved: ApprovedShift, shift: PlannedShift) =>
  approved.personId === shift.personId && sameSlot(approved, shift);
/** Mismo día, tipo, horario y valor (sin mirar quién es el titular). */
const sameSlot = (approved: ApprovedShift, shift: PlannedShift) =>
  approved.date === shift.date &&
  approved.kind === shift.kind &&
  approved.start === shift.start &&
  approved.end === shift.end &&
  approved.amount === shift.amount;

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
  // El rato de cada caja que ya cuenta para un turno: una misma franja no paga dos turnos.
  const claimed = new Map<WorkedRegister, [number, number][]>();
  const claim = (register: WorkedRegister, shift: PlannedShift) => {
    used.add(register);
    const from = Math.max(register.start, shift.start);
    const to = Math.min(register.end, shift.end);
    if (to > from) claimed.set(register, [...(claimed.get(register) ?? []), [from, to]]);
  };
  /** Lo que la caja estuvo abierta en el turno y todavía no cuenta para otro. */
  const free = (register: WorkedRegister, shift: PlannedShift) => {
    const from = Math.max(register.start, shift.start);
    const to = Math.min(register.end, shift.end);
    let total = Math.max(0, to - from);
    let cursor = from;
    for (const [start, end] of (claimed.get(register) ?? []).toSorted((a, b) => a[0] - b[0])) {
      const a = Math.max(start, cursor);
      const b = Math.min(end, to);
      if (b > a) {
        total -= b - a;
        cursor = b;
      }
    }
    return total;
  };
  const half = (shift: PlannedShift) => (shift.end - shift.start) / 2;
  const lead = scheduledOpeningLead;
  const planned = input.planned.toSorted((a, b) => a.start - b.start);
  // Primero cada quien reserva lo de sus propios turnos; solo lo que sobre de una caja puede cubrir a otro.
  const owned = new Map(
    planned.map((shift) => {
      const own = input.registers
        .filter((register) => register.personId === shift.personId && overlap(register, shift) > 0)
        .toSorted((a, b) => overlap(b, shift) - overlap(a, shift));
      own.forEach((register) => claim(register, shift));
      return [shift, own] as const;
    }),
  );
  /**
   * Una apertura autorizada cuando la persona no estaba programada y que ahora cae en un turno suyo
   * (la republicaron como titular): sin nota solo si cubrió de verdad al menos la mitad de ese turno y
   * es el que el aviso dijo que cubría (mismo día, tipo, horario y valor) o, si no había nadie
   * programado, el extra que se sugería.
   */
  const changedSince = (register: WorkedRegister, shift: PlannedShift) => {
    const approval = register.approval;
    if (!approval) return false;
    if (overlap(register, shift) < half(shift)) return true;
    if (approval.covers) return !sameSlot(approval.covers, shift);
    return !(
      !approval.planned.some((item) => input.canOpen.has(item.personId)) &&
      approval.extra.kind === shift.kind &&
      approval.extra.amount === shift.amount
    );
  };
  for (const shift of planned) {
    const base = { kind: shift.kind, plan: shift.plan };
    const own = owned.get(shift)!;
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
      // Si la caja sigue abierta después de la hora programada, el turno todavía no termina.
      const running = own.find((register) => register.open);
      const changed = !running && own.some((register) => changedSince(register, shift));
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: running ? 'now' : 'ok',
          text:
            registerText(running ?? own[0]) +
            (changed ? ' · la programación cambió después de autorizar la apertura' : ''),
          amount: shift.amount,
          ...(changed ? { review: true as const } : {}),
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
      .filter((register) => register.personId !== shift.personId && free(register, shift) >= half(shift))
      .toSorted((a, b) => free(b, shift) - free(a, shift))[0];
    if (cover) {
      claim(cover, shift);
      const coverName = input.names.get(cover.personId) ?? 'otra persona';
      // Sin nota solo si es el turno que nombró el aviso al autorizar y sigue igual (titular, horario y valor).
      const covers = cover.approval?.covers;
      const approval = covers && samePlan(covers, shift) ? approvedText(cover, input.names) : '';
      add(
        shift.personId,
        shift.name,
        shift.date,
        {
          ...base,
          status: 'missing',
          text: 'Lo cubrió ' + coverName + approval,
          amount: 0,
          ...(approval ? { approved: true as const } : {}),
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
            status: cover.open ? 'now' : 'cover',
            plan: 'No le tocaba',
            text: 'Cubrió a ' + firstName(shift.name) + ' · ' + registerText(cover).toLowerCase() + approval,
            amount: shift.amount,
            ...(approval ? { approved: true as const } : {}),
          },
          shift.start,
        );
      continue;
    }
    const anyone = input.registers.some((register) => overlap(register, shift) > 0);
    // La caja estuvo abierta casi todo el turno, pero ese rato ya cuenta para otro turno a la misma hora.
    const taken = input.registers.find(
      (register) => register.personId !== shift.personId && overlap(register, shift) >= half(shift),
    );
    add(
      shift.personId,
      shift.name,
      shift.date,
      {
        ...base,
        status: 'missing',
        text: taken
          ? 'La caja la tenía ' +
            firstName(input.names.get(taken.personId) ?? 'otra persona') +
            ', que ya cuenta para otro turno a esa hora'
          : anyone
            ? 'Otra persona abrió solo parte del turno'
            : 'No se abrió la caja',
        amount: 0,
      },
      shift.start,
    );
  }
  /** Quienes abren caja y estaban programados a la hora en que abrió (o empezaban dentro de la hora). */
  const plannedAt = (at: number) =>
    input.planned.filter(
      (shift) => input.canOpen.has(shift.personId) && shift.start - lead <= at && at < shift.end,
    );
  for (const register of input.registers) {
    const name = input.payable.get(register.personId);
    if (used.has(register) || !name) continue;
    const extra = input.extra(register);
    // Extra sin nota solo si al autorizar no había nadie programado, sigue sin haberlo y el valor es el mismo.
    // Un relevo o una cobertura parcial de un turno programado pide nota.
    const approved =
      !!register.approval &&
      !register.approval.planned.some((item) => input.canOpen.has(item.personId)) &&
      !plannedAt(register.start).length &&
      register.approval.extra.kind === extra.kind &&
      register.approval.extra.amount === extra.amount;
    add(
      register.personId,
      name,
      register.date,
      {
        kind: extra.kind,
        status: register.open ? 'now' : 'extra',
        plan: extra.plan,
        text: registerText(register) + (approved ? approvedText(register, input.names) : ''),
        amount: extra.amount,
        ...(approved ? { approved: true as const } : {}),
      },
      register.start,
    );
  }
  return [...days.values()]
    .map(({ starts: _starts, ...day }) => day)
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'es'));
}
