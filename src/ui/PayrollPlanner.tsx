import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { addDays, businessDay, periodStart } from '../domain/business-date.ts';
import { payrollData, payrollPeople, validatePayroll } from '../domain/payroll.ts';
import {
  assignColors,
  clock,
  copyWeek,
  dayName,
  draftFromWeek,
  kindLabels,
  maxShiftsPerDay,
  minutes,
  planWarnings,
  publishedWeek,
  rangeLabel,
  reasonLimit,
  shiftAmounts,
  shiftSpan,
  shiftTemplate,
  templateSlot,
  timeLabel,
  weekDates,
  weekdayIndex,
  weekNeighbors,
  type DraftDay,
  type ShiftKind,
} from '../domain/payroll-plan.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, money, Panel } from './components.tsx';
import { SchedulePoster } from './SchedulePoster.tsx';

const shortDays = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const monthShort = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const monthLong = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
const dayShort = (date: string) => Number(date.slice(8)) + ' ' + monthShort[Number(date.slice(5, 7)) - 1];
export const weekTitle = (week: string) => {
  const end = addDays(week, 6);
  return (
    'Semana del ' +
    Number(week.slice(8)) +
    (week.slice(5, 7) === end.slice(5, 7) ? '' : ' ' + monthShort[Number(week.slice(5, 7)) - 1]) +
    ' al ' +
    dayShort(end)
  );
};
const fullDay = (date: string) => {
  const name = dayName(date).split(' ')[0];
  return (
    name.charAt(0).toUpperCase() +
    name.slice(1) +
    ' ' +
    Number(date.slice(8)) +
    ' de ' +
    monthLong[Number(date.slice(5, 7)) - 1]
  );
};

interface Draft {
  days: DraftDay[];
  baseVersion: number;
}
interface Drag {
  date: string;
  index: number;
  mode: 'start' | 'end' | 'move';
  origin: [number, number];
  current: [number, number];
  x: number;
  width: number;
  axis: [number, number];
  moved: boolean;
}
const STEP = 15;
const EARLIEST = 5 * 60;
const LATEST = 30 * 60;

function storageKey(settingsId: string) {
  return 'dexter-nomina-borradores:' + settingsId;
}
function loadDrafts(key: string): Record<string, Draft> {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** Programación por turnos: se edita al instante en el dispositivo y se guarda toda la semana al publicar. */
export function PayrollPlanner() {
  const app = useApp();
  const { state, profiles, serverAt, actor } = app.data!;
  const payroll = payrollData(state);
  const template = shiftTemplate(payroll);
  const today = businessDay(serverAt);
  const thisWeek = periodStart(today, 'week');
  const key = storageKey(state.settings[0].id);
  const [week, setWeek] = useState(() =>
    publishedWeek(payroll, thisWeek) ? addDays(thisWeek, 7) : thisWeek,
  );
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => loadDrafts(key));
  const [selected, setSelected] = useState<string>();
  const [drag, setDrag] = useState<Drag>();
  const [undo, setUndo] = useState<{ week: string; draft?: Draft; text: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [poster, setPoster] = useState(false);
  const skipClick = useRef(false);

  useEffect(() => {
    try {
      if (Object.keys(drafts).length) localStorage.setItem(key, JSON.stringify(drafts));
      else localStorage.removeItem(key);
    } catch {
      /* El borrador local es una ayuda; sin almacenamiento solo vive en la pantalla. */
    }
  }, [drafts, key]);

  const people = payrollPeople(state, profiles);
  const published = publishedWeek(payroll, week);
  const names = new Map(people.map((person) => [person.id, person.name]));
  for (const entry of payroll.weeks ?? [])
    for (const day of entry.days)
      for (const shift of day.shifts) if (!names.has(shift.personId)) names.set(shift.personId, shift.name);
  const legacy =
    !published &&
    payroll.schedule.some((day) => day.scheduled && day.date >= week && day.date <= addDays(week, 6));
  const base = published ? draftFromWeek(week, published) : legacyDraft();
  const draft = drafts[week];
  const days = draft?.days ?? base;
  const dirty =
    JSON.stringify(days) !== JSON.stringify(base) ||
    (!published && days.some((day) => day.shifts.length || day.closed));
  /** Versión publicada sobre la que se empezó el borrador: si otro admin publica después, no se pisa. */
  const baseVersion = draft?.baseVersion ?? published?.version ?? 0;
  const stale = !!draft && baseVersion !== (published?.version ?? 0);
  const changedDays = published
    ? days.filter((day, index) => JSON.stringify(day) !== JSON.stringify(base[index])).length
    : 0;
  const colors = assignColors(
    payroll.colors ?? {},
    days.flatMap((day) => day.shifts.map((shift) => shift.personId)).filter(Boolean),
  );
  const warnings = planWarnings(days, names, weekNeighbors(payroll, week));
  const priced = (day: DraftDay) =>
    day.closed
      ? []
      : shiftAmounts(
          day.date,
          day.shifts,
          template,
          published?.days.find((item) => item.date === day.date),
        );
  const blocked = warnings.some((warning) => warning.blocking);

  function legacyDraft(): DraftDay[] {
    return weekDates(week).map((date) => ({
      date,
      closed: false,
      reason: '',
      shifts: payroll.schedule
        .filter((day) => day.scheduled && day.date === date)
        .map((day) => ({ personId: day.personId, kind: 'night' as const, ...hours('night', date) })),
    }));
  }
  function hours(kind: ShiftKind, date: string) {
    const { start, end } = templateSlot(template, kind, date);
    return { start, end };
  }
  function edit(change: (days: DraftDay[]) => void, label?: string) {
    const next = structuredClone(days);
    change(next);
    if (label) setUndo({ week, draft, text: label });
    setDrafts((current) => ({ ...current, [week]: { days: next, baseVersion } }));
  }
  function discard() {
    setUndo({ week, draft, text: 'Se descartaron los cambios.' });
    setDrafts(({ [week]: _removed, ...rest }) => rest);
  }
  function source(target: string) {
    const entry = publishedWeek(payroll, target);
    return drafts[target]?.days ?? (entry ? draftFromWeek(target, entry) : undefined);
  }
  function copyFrom(offset: number, label: string) {
    const from = source(addDays(week, offset));
    if (!from?.some((day) => day.shifts.length || day.closed)) {
      setError('La semana ' + (offset === -7 ? 'anterior' : 'de hace dos semanas') + ' no tiene turnos.');
      return;
    }
    setError('');
    edit((next) => next.splice(0, 7, ...copyWeek(from, week)), label);
  }

  const spans = days.flatMap((day) => (day.closed ? [] : day.shifts.map(shiftSpan)));
  const liveAxis: [number, number] = [
    Math.floor(Math.min(13 * 60, ...spans.map((span) => span[0])) / 60) * 60,
    Math.ceil(Math.max(25.5 * 60, ...spans.map((span) => span[1])) / 60) * 60,
  ];
  const axis = drag?.axis ?? liveAxis;
  const percent = (value: number) => ((value - axis[0]) / (axis[1] - axis[0])) * 100;
  const hoursOnAxis = Array.from(
    { length: (axis[1] - axis[0]) / 60 + 1 },
    (_, index) => axis[0] + index * 60,
  );

  function startDrag(event: ReactPointerEvent<HTMLButtonElement>, date: string, index: number) {
    if (event.button > 0) return;
    const track = event.currentTarget.parentElement!;
    const edge = (event.target as HTMLElement).dataset.edge;
    const span = shiftSpan(days.find((day) => day.date === date)!.shifts[index]);
    skipClick.current = false;
    setDrag({
      date,
      index,
      mode: edge === 'start' ? 'start' : edge === 'end' ? 'end' : 'move',
      origin: span,
      current: span,
      x: event.clientX,
      width: track.getBoundingClientRect().width || 1,
      axis: liveAxis,
      moved: false,
    });
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }
  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!drag) return;
    const pixels = event.clientX - drag.x;
    if (!drag.moved && Math.abs(pixels) < 4) return;
    const delta = Math.round(((pixels / drag.width) * (drag.axis[1] - drag.axis[0])) / STEP) * STEP;
    let [start, end] = drag.origin;
    if (drag.mode === 'start') start = Math.min(Math.max(start + delta, EARLIEST, end - 14 * 60), end - 60);
    else if (drag.mode === 'end') end = Math.max(Math.min(end + delta, LATEST, start + 14 * 60), start + 60);
    else {
      const length = end - start;
      start = Math.min(Math.max(start + delta, EARLIEST), LATEST - length);
      end = start + length;
    }
    setDrag({ ...drag, current: [start, end], moved: true });
  }
  function endDrag() {
    if (!drag) return;
    setDrag(undefined);
    if (!drag.moved) return;
    skipClick.current = true;
    setSelected(drag.date);
    edit((next) => {
      const shift = next.find((day) => day.date === drag.date)!.shifts[drag.index];
      shift.start = clock(drag.current[0]);
      shift.end = clock(drag.current[1]);
    });
  }

  async function publish() {
    setBusy(true);
    setError('');
    try {
      const input = {
        action: 'publish_week',
        week,
        version: baseVersion,
        days: days.map((day) => ({
          ...day,
          reason: day.reason.trim(),
          shifts: day.closed ? [] : day.shifts,
        })),
      };
      validatePayroll(
        state,
        input,
        { ...actor, online: app.online },
        serverAt ?? new Date().toISOString(),
        profiles,
      );
      const result = await app.run('payroll', input, { onlineOnly: true });
      setDrafts(({ [week]: _published, ...rest }) => rest);
      setUndo(undefined);
      app.toast(result.message);
    } catch (issue) {
      setError((issue as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const editing = selected ? days.find((day) => day.date === selected) : undefined;
  const editIndex = editing ? days.indexOf(editing) : -1;
  const totals = people
    .map((person) => {
      let count = 0;
      let amount = 0;
      for (const day of days) {
        const amounts = priced(day);
        if (!day.closed)
          day.shifts.forEach((shift, index) => {
            if (shift.personId !== person.id) return;
            count++;
            amount += amounts[index];
          });
      }
      return { ...person, count, amount };
    })
    .filter((person) => person.active || person.count);
  const status = !published
    ? { text: 'Sin publicar', tone: 'orange' as const }
    : dirty
      ? {
          text: changedDays === 1 ? '1 día con cambios' : changedDays + ' días con cambios',
          tone: 'orange' as const,
        }
      : { text: 'Publicada', tone: 'green' as const };

  return (
    <div className="plan-layout">
      <Panel className="plan-main">
        <div className="plan-week">
          <button
            className="button secondary"
            aria-label="Semana anterior"
            onClick={() => {
              setWeek(addDays(week, -7));
              setSelected(undefined);
            }}
          >
            ←
          </button>
          <div className="plan-week-title">
            <h2>{weekTitle(week)}</h2>
            <Badge tone={status.tone}>{status.text}</Badge>
            {week === thisWeek && <Badge tone="blue">Esta semana</Badge>}
          </div>
          <button
            className="button secondary"
            aria-label="Semana siguiente"
            onClick={() => {
              setWeek(addDays(week, 7));
              setSelected(undefined);
            }}
          >
            →
          </button>
        </div>
        <div className="button-row plan-tools">
          <button
            className="button secondary small"
            onClick={() => copyFrom(-7, 'Se copió la semana anterior.')}
          >
            Copiar semana anterior
          </button>
          <button
            className="button secondary small"
            onClick={() => copyFrom(-14, 'Se repitió la rotación de hace dos semanas.')}
          >
            Repetir la de hace dos semanas
          </button>
          {dirty && published && (
            <button className="button secondary small" onClick={discard}>
              Descartar cambios
            </button>
          )}
        </div>
        {legacy && !draft && (
          <p className="notice info">
            Esta semana se programó por días, sin mañana ni noche. Quedó como turnos de noche: revisa y
            publica.
          </p>
        )}
        {stale && (
          <p className="notice warning">
            Otro administrador publicó esta semana mientras tenías cambios sin publicar. Para no borrar lo que
            publicó, descarta tus cambios y vuelve a hacerlos sobre lo publicado.{' '}
            <button className="text-button strong" onClick={discard}>
              Descartar mis cambios
            </button>
          </p>
        )}
        {undo?.week === week && (
          <p className="notice success plan-undo" role="status">
            {undo.text}{' '}
            <button
              className="text-button strong"
              onClick={() => {
                setDrafts(({ [week]: _current, ...rest }) =>
                  undo.draft ? { ...rest, [week]: undo.draft } : rest,
                );
                setUndo(undefined);
              }}
            >
              Deshacer
            </button>
          </p>
        )}

        <div className="plan-grid" role="group" aria-label={'Turnos de la ' + weekTitle(week).toLowerCase()}>
          <div className="plan-row plan-axis" aria-hidden="true">
            <span />
            <div className="plan-track">
              {hoursOnAxis
                .filter((_, index) => index % 2 === 0)
                .map((value) => (
                  <span key={value} className="plan-tick" style={{ left: percent(value) + '%' }}>
                    {timeLabel(clock(value))}
                  </span>
                ))}
            </div>
          </div>
          {days.map((day) => {
            const list = day.closed
              ? []
              : day.shifts
                  .map((shift, index) => {
                    const live = drag && drag.date === day.date && drag.index === index;
                    return { shift, index, span: live ? drag.current : shiftSpan(shift), live };
                  })
                  .toSorted((a, b) => a.span[0] - b.span[0] || a.span[1] - b.span[1]);
            const morning = list.filter((item) => item.shift.kind === 'morning');
            const night = list.filter((item) => item.shift.kind === 'night');
            const handoffs = morning.flatMap((a) =>
              night.flatMap((b) => {
                const start = Math.max(a.span[0], b.span[0]);
                const end = Math.min(a.span[1], b.span[1]);
                return end > start ? [[start, end]] : [];
              }),
            );
            const custom =
              !day.closed &&
              day.shifts.some((shift) => {
                const slot = templateSlot(template, shift.kind, day.date);
                return slot.start !== shift.start || slot.end !== shift.end;
              });
            const tag = day.closed ? '' : day.reason || (custom ? 'Otro horario' : '');
            const rows = Math.max(1, list.length);
            return (
              <div key={day.date} className="plan-row">
                <button
                  className={'plan-day' + (selected === day.date ? ' selected' : '')}
                  aria-label={'Editar el ' + dayName(day.date)}
                  aria-expanded={selected === day.date}
                  onClick={() => setSelected(selected === day.date ? undefined : day.date)}
                >
                  <strong>{shortDays[weekdayIndex(day.date)]}</strong>
                  <span>{dayShort(day.date)}</span>
                  {tag && <em>{tag}</em>}
                </button>
                <div className="plan-track" style={{ height: rows * 44 + (rows - 1) * 8 + 20 }}>
                  {hoursOnAxis.map((value) => (
                    <span key={value} className="plan-line" style={{ left: percent(value) + '%' }} />
                  ))}
                  {handoffs.map(([start, end]) => (
                    <span
                      key={start}
                      className="plan-handoff"
                      style={{ left: percent(start) + '%', width: percent(end) - percent(start) + '%' }}
                    />
                  ))}
                  {day.closed && (
                    <div className="plan-closed">No se abre {day.reason && <small>{day.reason}</small>}</div>
                  )}
                  {!day.closed && !list.length && <div className="plan-empty">Sin turnos todavía</div>}
                  {list.map(({ shift, index, span, live }, row) => {
                    const name = names.get(shift.personId);
                    const range = rangeLabel({ start: clock(span[0]), end: clock(span[1]) });
                    return (
                      <button
                        key={index}
                        className={'plan-bar ' + shift.kind + (name ? '' : ' empty') + (live ? ' live' : '')}
                        style={{
                          left: percent(span[0]) + '%',
                          width: Math.max(2, percent(span[1]) - percent(span[0])) + '%',
                          top: 10 + row * 52,
                        }}
                        aria-label={
                          kindLabels[shift.kind] +
                          ', ' +
                          (name ?? 'por asignar') +
                          ', ' +
                          range +
                          '. Arrastra para cambiar la hora; toca para editar el día.'
                        }
                        onClick={() => {
                          if (skipClick.current) {
                            skipClick.current = false;
                            return;
                          }
                          setSelected(day.date);
                        }}
                        onPointerDown={(event) => startDrag(event, day.date, index)}
                        onPointerMove={moveDrag}
                        onPointerUp={endDrag}
                        onPointerCancel={() => setDrag(undefined)}
                      >
                        <span
                          className="plan-fill"
                          style={name ? { background: colors[shift.personId] } : undefined}
                        >
                          <b className="plan-name">{name ?? 'Por asignar'}</b>
                          <b className="plan-initial">{(name ?? '?').charAt(0)}</b>
                          <span className="plan-range">{range}</span>
                        </span>
                        <span className="plan-grip" data-edge="start" />
                        <span className="plan-grip end" data-edge="end" />
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        <div className="plan-legend">
          <span>
            <i className="morning" />
            Mañana
          </span>
          <span>
            <i className="night" />
            Noche
          </span>
          <span>
            <i className="handoff" />
            Relevo
          </span>
          <span>Arrastra una barra para cambiar las horas; tócala para editar el día.</span>
        </div>

        {editing && (
          <section className="plan-editor" aria-label={'Editar ' + fullDay(editing.date)}>
            <div className="plan-editor-head">
              <h3>{fullDay(editing.date)}</h3>
              <button className="button secondary small" onClick={() => setSelected(undefined)}>
                Listo
              </button>
            </div>
            <label className="plan-check">
              <input
                type="checkbox"
                checked={editing.closed}
                onChange={(event) =>
                  edit((next) => {
                    const day = next[editIndex];
                    day.closed = event.target.checked;
                    if (!day.closed && !day.shifts.length)
                      day.shifts = (['morning', 'night'] as const).map((kind) => ({
                        personId: '',
                        kind,
                        ...hours(kind, day.date),
                      }));
                  })
                }
              />
              No se abre este día
            </label>
            {!editing.closed && (
              <>
                {editing.shifts.map((shift, index) => (
                  <div key={index} className="plan-shift-row">
                    <label className="field">
                      Quién
                      <select
                        value={shift.personId}
                        onChange={(event) =>
                          edit((next) => {
                            next[editIndex].shifts[index].personId = event.target.value;
                          })
                        }
                      >
                        <option value="">Por asignar</option>
                        {people
                          .filter((person) => person.active || person.id === shift.personId)
                          .map((person) => (
                            <option key={person.id} value={person.id}>
                              {person.name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="field">
                      Turno
                      <select
                        value={shift.kind}
                        onChange={(event) =>
                          edit((next) => {
                            const kind = event.target.value === 'night' ? 'night' : 'morning';
                            Object.assign(next[editIndex].shifts[index], {
                              kind,
                              ...hours(kind, editing.date),
                            });
                          })
                        }
                      >
                        <option value="morning">Mañana</option>
                        <option value="night">Noche</option>
                      </select>
                    </label>
                    {(['start', 'end'] as const).map((edge) => (
                      <label key={edge} className="field">
                        {edge === 'start' ? 'Entra' : 'Sale'}
                        <input
                          type="time"
                          step={900}
                          value={shift[edge]}
                          onChange={(event) => {
                            const value = event.target.value;
                            if (!/^\d{2}:\d{2}$/.test(value) || minutes(value) % STEP) return;
                            const [start, end] = shiftSpan({ ...shift, [edge]: value });
                            if (end - start < 60 || end - start > 14 * 60) return;
                            edit((next) => {
                              next[editIndex].shifts[index][edge] = value;
                            });
                          }}
                        />
                      </label>
                    ))}
                    <div className="plan-shift-end">
                      <span>
                        Vale <strong>{money(priced(editing)[index] ?? 0)}</strong>
                      </span>
                      <button
                        className="button secondary small"
                        aria-label={'Quitar el turno ' + (index + 1)}
                        onClick={() =>
                          edit((next) => {
                            next[editIndex].shifts.splice(index, 1);
                          })
                        }
                      >
                        Quitar
                      </button>
                    </div>
                  </div>
                ))}
                <div className="button-row">
                  {(['morning', 'night'] as const).map((kind) => (
                    <button
                      key={kind}
                      className="button secondary small"
                      disabled={editing.shifts.length >= maxShiftsPerDay}
                      onClick={() =>
                        edit((next) => {
                          next[editIndex].shifts.push({ personId: '', kind, ...hours(kind, editing.date) });
                        })
                      }
                    >
                      + Turno de {kind === 'morning' ? 'mañana' : 'noche'}
                    </button>
                  ))}
                  {editing.shifts.some((shift) => {
                    const slot = templateSlot(template, shift.kind, editing.date);
                    return slot.start !== shift.start || slot.end !== shift.end;
                  }) && (
                    <button
                      className="button secondary small"
                      onClick={() =>
                        edit((next) => {
                          next[editIndex].shifts.forEach((shift) =>
                            Object.assign(shift, hours(shift.kind, editing.date)),
                          );
                        })
                      }
                    >
                      Volver a las horas de siempre
                    </button>
                  )}
                </div>
              </>
            )}
            <label className="field plan-reason">
              Motivo en el cartel (opcional)
              <input
                value={editing.reason}
                maxLength={reasonLimit}
                placeholder="Ej.: Festivo"
                onChange={(event) =>
                  edit((next) => {
                    next[editIndex].reason = event.target.value;
                  })
                }
              />
            </label>
          </section>
        )}
      </Panel>

      <aside className="plan-side">
        <Panel title="Publicar la semana">
          <div className="plan-side-body">
            <p className="plan-muted">
              {!published
                ? 'Los cajeros todavía no ven esta semana.'
                : dirty
                  ? 'Los cajeros ven la versión publicada; estos cambios todavía no.'
                  : 'Los cajeros ya ven esta semana en «Mi horario».'}
            </p>
            <ul className="plan-warnings">
              {warnings.length ? (
                warnings.map((warning) => (
                  <li key={warning.text} className={warning.blocking ? 'blocking' : ''}>
                    {warning.text}
                  </li>
                ))
              ) : (
                <li className="ok">Todo asignado y cubierto.</li>
              )}
            </ul>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button
              className="button primary full"
              disabled={busy || !app.online || blocked || !dirty || stale}
              onClick={() => void publish()}
            >
              Publicar semana
            </button>
            <p className="plan-muted small">
              {!app.online
                ? 'Conéctate para publicar.'
                : blocked
                  ? 'Asigna los turnos que faltan para poder publicar.'
                  : !dirty
                    ? 'No hay cambios para publicar.'
                    : 'Se guarda toda la semana de una vez. A quien le cambió el horario le sale «Cambió».'}
            </p>
            <button className="button secondary full" disabled={!published} onClick={() => setPoster(true)}>
              Cartel para el grupo
            </button>
          </div>
        </Panel>
        <Panel title="Quién trabaja">
          <div className="plan-side-body">
            <p className="plan-muted small">Con el valor de cada turno. Solo lo ven los administradores.</p>
            <ul className="plan-people">
              {totals.map((person) => (
                <li key={person.id}>
                  <i style={{ background: colors[person.id] ?? '#c9d3cf' }} />
                  <span>
                    <strong>{person.name}</strong>
                    <small>
                      {person.count
                        ? person.count + (person.count === 1 ? ' turno' : ' turnos')
                        : 'Sin turnos'}
                    </small>
                  </span>
                  <strong>{money(person.amount)}</strong>
                </li>
              ))}
            </ul>
            <div className="plan-total">
              <span>Total de la semana</span>
              <strong>{money(totals.reduce((sum, person) => sum + person.amount, 0))}</strong>
            </div>
          </div>
        </Panel>
      </aside>
      {poster && published && (
        <SchedulePoster
          week={{
            week,
            colors: payroll.colors ?? {},
            days: published.days.map(({ shifts, ...day }) => ({
              ...day,
              shifts: shifts.map(({ amount: _amount, ...shift }) => shift),
            })),
          }}
          onClose={() => setPoster(false)}
        />
      )}
    </div>
  );
}
