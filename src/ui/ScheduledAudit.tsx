import { isShiftCashier, shiftBlocksSales } from '../domain/access.ts';
import { businessDay } from '../domain/business-date.ts';
import { useEffect } from 'react';
import { useApp } from '../lib/store.tsx';
/** Todos los dispositivos pueden activar una programación ya autorizada; el servidor decide una sola vez. */
export function ScheduledAudit() {
  const app = useApp(),
    schedule = app.data?.state.settings[0].scheduledSurpriseAudit;
  useEffect(() => {
    if (!schedule || !app.online || (schedule.scope && businessDay(schedule.at) !== businessDay())) return;
    let cancelled = false,
      timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const shift = app.data?.state.shifts.find((s) => s.status === 'open');
      const actor = app.data?.actor;
      const available =
        !!shift &&
        !!actor &&
        (actor.role === 'admin' || isShiftCashier(actor, shift)) &&
        !app.data?.state.settings[0].auditId &&
        !shiftBlocksSales(shift);
      if (cancelled) return;
      if (schedule.scope && businessDay(schedule.at) !== businessDay()) return;
      if (available && Date.now() >= Date.parse(schedule.at))
        try {
          await app.run(
            'start_audit',
            { activateScheduled: true, scheduleId: schedule.id },
            { onlineOnly: true },
          );
          return;
        } catch {}
      if (!cancelled) timer = setTimeout(() => void check(), 30000);
    };
    timer = setTimeout(
      () => void check(),
      Math.min(30000, Math.max(0, Date.parse(schedule.at) - Date.now())),
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [schedule?.id, schedule?.at, app.online, app.run, app.data?.revision]);
  return null;
}
