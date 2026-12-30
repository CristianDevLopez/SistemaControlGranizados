import { addDays, businessDay, rangeError } from './business-date.ts';
import { DomainError, type Settings, type Shift, type State } from './types.ts';

export interface OperatingCutoff {
  id: string;
  minutes: number;
  effectiveDate: string;
  approvedAt: string;
  by: string;
}
export const DEFAULT_CUTOFF_MINUTES = 360;
export const OPERATING_DAY_LABEL = 'Día operativo (el turno de la noche cuenta para el día en que abrió)';
export function cutoffMinutes(settings: Settings, at: string | Date = new Date()) {
  const day = businessDay(at);
  return (
    settings.operatingCutoffs
      ?.filter((c) => c.effectiveDate <= day)
      .sort(
        (a, b) => b.effectiveDate.localeCompare(a.effectiveDate) || b.approvedAt.localeCompare(a.approvedAt),
      )[0]?.minutes ?? DEFAULT_CUTOFF_MINUTES
  );
}
export const cutoffTime = (minutes: number) =>
  String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
export function operatingDay(settings: Settings, at: string | Date = new Date()) {
  return businessDay(new Date(new Date(at).getTime() - cutoffMinutes(settings, at) * 60000));
}
export function shiftBusinessDate(state: Pick<State, 'settings'>, shift: Shift) {
  return (
    shift.businessDate ??
    operatingDay(state.settings[0], shift.openedAt || shift.requestedAt || new Date().toISOString())
  );
}
export function shiftExpiresAt(state: Pick<State, 'settings'>, shift: Shift) {
  return (
    shift.operationalExpiresAt ??
    `${addDays(shiftBusinessDate(state, shift), 1)}T${cutoffTime(shift.operationalCutoffMinutes ?? cutoffMinutes(state.settings[0], shift.openedAt || shift.requestedAt || new Date().toISOString()))}:00-05:00`
  );
}
export function shiftExpired(state: Pick<State, 'settings'>, shift: Shift, at: string | Date = new Date()) {
  return (
    Date.parse(String(at instanceof Date ? at.toISOString() : at)) >= Date.parse(shiftExpiresAt(state, shift))
  );
}
export function expiredShiftMessage(state: Pick<State, 'settings'>, shift: Shift) {
  return `Este turno es del ${shiftBusinessDate(state, shift)}. Ciérralo y abre uno nuevo para seguir vendiendo.`;
}
export function assertNewOrderTime(state: State, shift: Shift, at: string) {
  if (shiftExpired(state, shift, at))
    throw new DomainError(expiredShiftMessage(state, shift), 'SHIFT_EXPIRED');
}
export function configureCutoff(
  settings: Settings,
  input: Record<string, any>,
  id: string,
  by: string,
  at: string,
) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.operatingCutoff))
    throw new DomainError('Selecciona una hora de corte válida.');
  const effectiveDate = String(input.operatingCutoffFrom ?? '');
  if (rangeError({ from: effectiveDate, to: effectiveDate }) || effectiveDate < businessDay(at))
    throw new DomainError('La vigencia debe ser hoy o una fecha futura al aprobar.');
  const [hour, minute] = input.operatingCutoff.split(':').map(Number);
  (settings.operatingCutoffs ??= []).push({
    id,
    by,
    approvedAt: at,
    effectiveDate,
    minutes: hour * 60 + minute,
  });
}

/** Fallback for old clients/history; persisted dates always win. Never replaces real timestamps. */
export function recordBusinessDate(state: State, record: object): string {
  const row = record as Record<string, any>;
  if (row.businessDate) return row.businessDate;
  if (['treasury', 'personal'].includes(row.source)) return operatingDay(state.settings[0], row.at);
  const reference = row.referenceId ?? row.merma?.sourceId;
  const order = row.orderId
    ? state.orders.find((o) => o.id === row.orderId)
    : reference
      ? state.orders.find((o) => o.id === reference)
      : undefined;
  const count = reference ? state.counts.find((c) => c.id === reference) : undefined;
  const shiftId = row.shiftId ?? row.merma?.shiftId ?? order?.shiftId ?? count?.shiftId ?? reference;
  const shift = state.shifts.find((s) => s.id === shiftId || s === record);
  if (shift) return shiftBusinessDate(state, shift);
  if (order?.businessDate) return order.businessDate;
  if (count?.businessDate) return count.businessDate;
  const date =
    row.merma?.accountingAt ??
    row.paidAt ??
    row.at ??
    row.openedAt ??
    row.createdAt ??
    row.requestedAt ??
    row.issuedAt;
  return date ? operatingDay(state.settings[0], date) : '';
}

/**
 * Día operativo de una apertura ligada a la programación publicada. Si se abre antes del corte para un
 * turno programado del día siguiente (p. ej. a las 5:30 am para el de 6 am), el turno es de ese día.
 */
export function plannedOpeningDate(plannedDates: string[], day: string) {
  const dates = [...new Set(plannedDates)];
  return dates.length === 1 && dates[0] > day ? dates[0] : day;
}

/** Stamp only newly recorded events; historic immutable rows are backfilled by the migration. */
export function stampBusinessDates(before: State, state: State) {
  const priorShifts = new Map(before.shifts.map((shift) => [shift.id, shift]));
  for (const shift of state.shifts) {
    if (shift.openedAt && !priorShifts.get(shift.id)?.openedAt) {
      shift.businessDate = plannedOpeningDate(
        shift.scheduledOpening
          ? [shift.scheduledOpening.date]
          : (shift.unscheduledApproval?.planned ?? []).map((item) => item.date),
        operatingDay(state.settings[0], shift.openedAt),
      );
      shift.operationalCutoffMinutes = cutoffMinutes(state.settings[0], shift.openedAt);
      shift.operationalExpiresAt = `${addDays(shift.businessDate, 1)}T${cutoffTime(shift.operationalCutoffMinutes)}:00-05:00`;
    }
  }
  for (const key of [
    'orders',
    'payments',
    'expenses',
    'counts',
    'requests',
    'bags',
    'packages',
    'coupons',
  ] as const) {
    const old = new Set(before[key].map((r) => r.id));
    for (const item of state[key]) {
      const row = item as unknown as Record<string, any>;
      if (!old.has(row.id) && !row.businessDate) row.businessDate = recordBusinessDate(state, row);
    }
  }
  const priorOrders = new Map(before.orders.map((o) => [o.id, o]));
  for (const order of state.orders) {
    const prior = priorOrders.get(order.id);
    const old = new Set(prior?.tastings?.map((t) => t.id));
    for (const tasting of order.tastings ?? [])
      if (!old.has(tasting.id)) tasting.businessDate = recordBusinessDate(state, order);
  }
}

export function summaryTime(settings: Settings, at: string | Date = new Date()) {
  const telegram = settings.v4?.telegram;
  return telegram?.summaryFollowsCutoff !== false &&
    (!telegram?.dailyTime || telegram.dailyTime === '22:00' || telegram.summaryFollowsCutoff)
    ? cutoffTime(cutoffMinutes(settings, at))
    : (telegram?.dailyTime ?? cutoffTime(cutoffMinutes(settings, at)));
}
