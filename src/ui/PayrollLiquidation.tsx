import { useState } from 'react';
import { addDays, businessDay, periodStart } from '../domain/business-date.ts';
import {
  paidInMonth,
  payrollData,
  payrollLineTotal,
  payrollPeople,
  payrollRate,
  payrollReviewAllowed,
  payrollWeeks,
  registerOpen,
  validatePayroll,
  weekLines,
  type PayrollLine,
  type PayrollLiquidation,
  type WeekEntry,
  type WeekStatus,
} from '../domain/payroll.ts';
import { dayName, publishedWeek, weekDates } from '../domain/payroll-plan.ts';
import {
  evidenceChanged,
  fromEvidence,
  manualShifts,
  needsReview,
  statusLabels,
  stillRunning,
  type LineShift,
} from '../domain/payroll-week.ts';
import { profitSource } from '../domain/profit-distributions.ts';
import type { Expense } from '../domain/types.ts';
import { csv, downloadFile } from '../lib/export.ts';
import { payrollExportRows, payrollReceipt } from '../lib/payroll-files.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, date, Empty, money, MoneyInput, Panel } from './components.tsx';
import { ExpenseCorrectionActions } from './ExpenseCorrections.tsx';
import { weekTitle } from './PayrollPlanner.tsx';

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
/** «lunes 4 ene». */
export const dateLabel = (day: string) => dayName(day) + ' ' + monthShort[Number(day.slice(5, 7)) - 1];
/** «Lun 4». */
const shortDay = (day: string) => {
  const [name, number] = dayName(day).split(' ');
  return name.charAt(0).toUpperCase() + name.slice(1, 3) + ' ' + number;
};
const rangeText = (entry: Pick<WeekEntry, 'from' | 'to' | 'weekly'>) =>
  entry.weekly
    ? weekTitle(entry.from)
    : 'Del ' +
      Number(entry.from.slice(8)) +
      ' ' +
      monthShort[Number(entry.from.slice(5, 7)) - 1] +
      ' al ' +
      Number(entry.to.slice(8)) +
      ' ' +
      monthShort[Number(entry.to.slice(5, 7)) - 1];
const lineKey = (line: Pick<PayrollLine, 'personId' | 'date'>) => line.personId + ':' + line.date;
/** La evidencia de ahora con los valores y notas ya escritos; los agregados a mano se conservan. */
function withLatest(current: PayrollLine[], latest: PayrollLine[]) {
  const saved = new Map(current.map((line) => [lineKey(line), line]));
  const fresh = new Set(latest.map(lineKey));
  return [
    ...latest.map((line) => {
      const old = saved.get(lineKey(line));
      return old ? { ...line, worked: old.worked, amount: old.amount, note: old.note } : line;
    }),
    ...current.filter((line) => !fresh.has(lineKey(line)) && !fromEvidence(line)),
  ];
}
const differs = (line: PayrollLine) => (line.worked ? line.amount : 0) !== line.defaultAmount;
const noteRequired = (line: PayrollLine) => needsReview(line) || differs(line);

const statusMeta: Record<WeekStatus, { text: string; tone: 'blue' | 'orange' | 'green' }> = {
  open: { text: 'En curso', tone: 'blue' },
  due: { text: 'Por liquidar', tone: 'orange' },
  draft: { text: 'Borrador', tone: 'orange' },
  pending: { text: 'Por aprobar', tone: 'orange' },
  paid: { text: 'Pagada', tone: 'green' },
};
const shiftTone: Record<LineShift['status'], 'neutral' | 'green' | 'orange' | 'red' | 'blue'> = {
  ok: 'green',
  cover: 'orange',
  missing: 'red',
  extra: 'orange',
  unverified: 'neutral',
  future: 'neutral',
  now: 'blue',
};

export function groupLines(lines: PayrollLine[]) {
  const groups = new Map<string, PayrollLine[]>();
  for (const line of lines) {
    const group = groups.get(line.personId);
    if (group) group.push(line);
    else groups.set(line.personId, [line]);
  }
  return [...groups].toSorted((a, b) => a[1][0].name.localeCompare(b[1][0].name, 'es'));
}

export function ErrorMessage({ error }: { error: string }) {
  return error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;
}

/** Envía una acción de nómina después de validarla en el equipo, con el mismo motor del servidor. */
export function usePayrollActions() {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (
    action: string,
    payload: Record<string, unknown>,
    done?: (referenceId?: string) => void,
  ) => {
    setBusy(true);
    setError('');
    try {
      const { actor, state, profiles, serverAt } = app.data!;
      const input = { action, ...payload };
      validatePayroll(
        state,
        input,
        { ...actor, online: app.online },
        serverAt ?? new Date().toISOString(),
        profiles,
      );
      const result = await app.run('payroll', input, { onlineOnly: true });
      app.toast(result.message);
      done?.(result.referenceId);
    } catch (issue) {
      setError((issue as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { act, disabled: busy || !app.online, error };
}

export function Receipt({ expense }: { expense: Expense }) {
  const [feedback, setFeedback] = useState('');
  const share = async (send: boolean) => {
    try {
      setFeedback('');
      const file = payrollReceipt(expense);
      if (send && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Comprobante de nómina' });
      } else {
        downloadFile(file, file.name, file.type);
        if (send) setFeedback('Comprobante descargado. Puedes adjuntarlo en un mensaje.');
      }
    } catch (problem) {
      if ((problem as Error).name !== 'AbortError') setFeedback((problem as Error).message);
    }
  };
  return (
    <>
      <button className="text-button" onClick={() => void share(true)}>
        Compartir comprobante
      </button>
      <button className="text-button" onClick={() => void share(false)}>
        Descargar comprobante
      </button>
      {feedback && <small role="status">{feedback}</small>}
    </>
  );
}

/** Aprobar (registra el pago) o devolver a borrador. Solo otro administrador que no maneje el origen. */
export function PayrollDecision({ liquidation }: { liquidation: PayrollLiquidation }) {
  const { actor, state } = useApp().data!;
  const { act, disabled, error } = usePayrollActions();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const allowed = actor.role === 'admin' && payrollReviewAllowed(state, liquidation, actor.id);
  if (actor.role !== 'admin' || liquidation.status !== 'pending') return null;
  if (liquidation.by === actor.id)
    return <p className="plan-muted">Tú la armaste: la aprueba otro administrador.</p>;
  return (
    <div className="fields-form">
      {!allowed && <p>Espera la decisión de otro administrador que pueda autorizar el pago.</p>}
      {rejecting && (
        <label className="field">
          Motivo de rechazo
          <textarea maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
      )}
      <div className="button-row">
        {allowed && (
          <button
            className="button primary"
            disabled={disabled}
            onClick={() =>
              void act('approve', { liquidationId: liquidation.id, version: liquidation.version })
            }
          >
            Aprobar y registrar pago
          </button>
        )}
        <button
          className="button secondary"
          disabled={disabled || (rejecting && !reason.trim())}
          onClick={() => {
            if (rejecting)
              void act('reject', { liquidationId: liquidation.id, version: liquidation.version, reason });
            else setRejecting(true);
          }}
        >
          {rejecting ? 'Devolver a borrador' : 'Rechazar'}
        </button>
      </div>
      <ErrorMessage error={error} />
    </div>
  );
}

/** Tarjeta de una liquidación por aprobar en la bandeja de pendientes. */
export function PayrollApproval({ liquidation }: { liquidation: PayrollLiquidation }) {
  const { state, profiles } = useApp().data!;
  const sourceName = liquidation.source.startsWith('cash:')
    ? 'Caja del turno'
    : (state.locations.find((item) => item.id === liquidation.source)?.name ?? 'Cuenta');
  const weekly =
    periodStart(liquidation.from, 'week') === liquidation.from &&
    addDays(liquidation.from, 6) === liquidation.to;
  const review = liquidation.lines.filter(needsReview).length;
  return (
    <article className="request-card">
      <h3>Nómina · {rangeText({ ...liquidation, weekly })}</h3>
      <p>
        {money(payrollLineTotal(liquidation.lines))} · {sourceName}
      </p>
      <p>La aprobación registra el pago completo desde el origen elegido.</p>
      <p>
        Envió {profiles.find((person) => person.id === liquidation.by)?.name ?? 'Administrador'} ·{' '}
        {date(liquidation.submittedAt)}
        {review > 0 && (
          <>
            {' '}
            <Badge tone="orange">
              {review === 1 ? '1 día no coincide' : review + ' días no coinciden'} con lo programado
            </Badge>
          </>
        )}
      </p>
      <details>
        <summary>Revisar días y valores</summary>
        {groupLines(liquidation.lines).map(([id, lines]) => (
          <div key={id}>
            <h4>
              {lines[0].name} · {money(payrollLineTotal(lines))}
            </h4>
            <ul>
              {lines
                .toSorted((a, b) => a.date.localeCompare(b.date))
                .map((line) => (
                  <li key={line.date}>
                    {shortDay(line.date)} · {line.worked ? money(line.amount) : 'Sin pago'}
                    {line.shifts?.map((shift, index) => (
                      <span key={index}>
                        {' · '}
                        <Badge tone={shiftTone[shift.status]}>{statusLabels[shift.status]}</Badge>{' '}
                        {shift.text}
                      </span>
                    ))}
                    {differs(line) && (
                      <>
                        {' '}
                        <Badge tone="orange">Sugerido {money(line.defaultAmount)}</Badge>
                      </>
                    )}
                    {line.note && ' · ' + line.note}
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </details>
      <PayrollDecision liquidation={liquidation} />
    </article>
  );
}

/** Liquidación del lunes: una semana a la vez, con lo programado, lo que pasó y el historial. */
export function PayrollLiquidations() {
  const { state, profiles, serverAt } = useApp().data!;
  const at = serverAt ?? new Date().toISOString();
  const entries = payrollWeeks(state, profiles, at);
  const fallback =
    entries.find((entry) => ['due', 'draft', 'pending'].includes(entry.status)) ?? entries.at(-1);
  // La semana que se abrió primero queda elegida: al aprobarla no salta a otra y se ven los comprobantes.
  const [selected, setSelected] = useState(() => fallback?.key);
  const entry = entries.find((item) => item.key === selected) ?? fallback;
  return (
    <div className="pay-layout">
      {entry ? (
        <WeekView
          key={entry.key + ':' + (entry.liquidation?.version ?? 0)}
          entry={entry}
          entries={entries}
          select={setSelected}
        />
      ) : (
        <Panel title="Liquidación">
          <Empty title="Sin semanas para liquidar" />
        </Panel>
      )}
      <aside className="pay-side">
        <WeekList entries={entries} current={entry?.key} select={setSelected} />
        <MonthPaid />
      </aside>
    </div>
  );
}

function WeekList({
  entries,
  current,
  select,
}: {
  entries: WeekEntry[];
  current?: string;
  select: (key: string) => void;
}) {
  return (
    <Panel title="Semanas">
      <ul className="pay-weeks">
        {entries.toReversed().map((entry) => {
          const meta = statusMeta[entry.status];
          const payday = addDays(entry.to, 1);
          const sub =
            entry.status === 'paid'
              ? 'Pagada el ' + dateLabel(businessDay(entry.liquidation?.paidAt ?? entry.to))
              : entry.status === 'open'
                ? 'Se liquida el ' + dateLabel(payday) + ' · estimado'
                : entry.weekly
                  ? 'Se paga el ' + dateLabel(payday)
                  : meta.text;
          return (
            <li key={entry.key}>
              <button
                className={'pay-week' + (entry.key === current ? ' selected' : '')}
                aria-current={entry.key === current ? 'true' : undefined}
                onClick={() => select(entry.key)}
              >
                <span>
                  <strong>{rangeText(entry).replace('Semana del ', '')}</strong>
                  <small>{sub}</small>
                </span>
                <span className="pay-week-end">
                  <strong>{money(entry.total)}</strong>
                  <Badge tone={meta.tone}>{meta.text}</Badge>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function MonthPaid() {
  const { state, serverAt } = useApp().data!;
  const today = businessDay(serverAt);
  const paid = paidInMonth(state, today.slice(0, 7));
  const days = paid.days.map((day) => Number(day.slice(8)));
  const exportFile = (file: 'nomina_dias' | 'nomina_liquidaciones') => {
    const columns =
      file === 'nomina_dias'
        ? ['fecha', 'persona', 'valor', 'nota', 'liquidacion']
        : ['liquidacion', 'desde', 'hasta', 'estado', 'fecha_pago', 'origen', 'total'];
    downloadFile(csv(payrollExportRows(state)[file], columns), file + '.csv', 'text/csv;charset=utf-8');
  };
  return (
    <Panel title={'Pagado en ' + monthLong[Number(today.slice(5, 7)) - 1]}>
      <div className="pay-side-body">
        <p className="pay-month">
          <strong>{money(paid.total)}</strong>
          <small>
            {days.length
              ? 'Pagos del ' + days.join(', ').replace(/, (\d+)$/, ' y $1')
              : 'Todavía no hay pagos este mes'}
          </small>
        </p>
        <div className="button-row">
          <button className="button secondary small" onClick={() => exportFile('nomina_dias')}>
            Exportar días liquidados
          </button>
          <button className="button secondary small" onClick={() => exportFile('nomina_liquidaciones')}>
            Exportar liquidaciones
          </button>
        </div>
      </div>
    </Panel>
  );
}

function WeekView({
  entry,
  entries,
  select,
}: {
  entry: WeekEntry;
  entries: WeekEntry[];
  select: (key: string) => void;
}) {
  const app = useApp();
  const { state, profiles, actor, serverAt } = app.data!;
  const at = serverAt ?? new Date().toISOString();
  const payroll = payrollData(state);
  const liquidation = entry.liquidation;
  const nameOf = (id?: string) => profiles.find((person) => person.id === id)?.name ?? 'Administrador';
  const editable = entry.status === 'due' || (entry.status === 'draft' && liquidation?.by === actor.id);
  // Lo que dicen hoy la programación y las aperturas; se recalcula en cada sincronización.
  const latest =
    entry.status === 'open' || editable
      ? weekLines(state, profiles, entry.from, entry.to, at, liquidation?.id)
      : undefined;
  const [edited, setLines] = useState<PayrollLine[]>(() => {
    if (!editable || !latest) return [];
    return liquidation ? withLatest(liquidation.lines, latest) : latest;
  });
  // Solo se guarda lo que se edita: la semana en curso y las enviadas se muestran tal como están.
  const lines = editable ? edited : entry.status === 'open' ? latest! : (liquidation?.lines ?? []);
  // Otro administrador republicó la semana o terminó un turno: se actualiza sin perder lo escrito.
  const stale = editable && !!latest && evidenceChanged(lines, latest);
  // Lo mismo que revisa el servidor: un turno sin terminar o cualquier caja abierta de la semana,
  // también la de un administrador que no está en la nómina.
  const running = lines.some(stillRunning) || registerOpen(state, entry.from, entry.to, at);
  const [source, setSource] = useState(liquidation?.source ?? '');
  const [extraPerson, setExtraPerson] = useState('');
  const [extraDate, setExtraDate] = useState(entry.from);
  const { act, disabled, error } = usePayrollActions();

  const index = entries.findIndex((item) => item.key === entry.key);
  const meta = statusMeta[entry.status];
  const payday = addDays(entry.to, 1);
  const paid = entry.status === 'paid';
  const total = paid ? entry.total : payrollLineTotal(lines);
  const shifts = lines.flatMap((line) => line.shifts ?? []);
  const review = lines.filter(needsReview).length;
  const missingNotes = editable ? lines.filter((line) => noteRequired(line) && !line.note.trim()).length : 0;
  const people = payrollPeople(state, profiles).filter((person) => person.active);
  const colors = payroll.colors ?? {};
  const closedDays = (publishedWeek(payroll, entry.from)?.days ?? []).filter(
    (day) => day.closed && day.date >= entry.from && day.date <= entry.to,
  );
  const active = state.shifts.find((shift) => shift.status === 'open');
  const sources = [...state.locations.map(({ id }) => id), ...(active ? ['cash:' + active.id] : [])].flatMap(
    (id) => profitSource(state, id) ?? [],
  );
  const sourceName = (id = '') =>
    id.startsWith('cash:')
      ? 'la caja del turno'
      : (state.locations.find((location) => location.id === id)?.name ?? 'la cuenta');
  const payments = liquidation
    ? state.expenses.filter((expense) => expense.payroll?.liquidationId === liquidation.id)
    : [];
  const paidOn = liquidation?.paidAt ? dateLabel(businessDay(liquidation.paidAt)) : '';

  const planned = shifts.filter((shift) => shift.status !== 'extra' && shift.status !== 'cover');
  const kpis: [string, string, boolean?][] =
    entry.status === 'open'
      ? [
          ['Total estimado', money(total)],
          ['Turnos programados', String(planned.length)],
          [
            'Ya pasaron',
            String(planned.filter((shift) => shift.status !== 'future' && shift.status !== 'now').length),
          ],
          ['Se liquida el', dateLabel(payday)],
        ]
      : [
          [paid ? 'Total pagado' : 'Total a pagar', money(total)],
          ['Días pagados', String(lines.filter((line) => line.worked && line.amount > 0).length)],
          ['No coincide con lo programado', String(review)],
          ['Notas que faltan', String(missingNotes), missingNotes > 0],
        ];
  const intro = {
    open:
      'Va en curso; se liquida el ' +
      dateLabel(payday) +
      '. Por ahora el total es un estimado con lo programado.',
    due: 'Terminó. La app la armó con lo programado y con quién abrió la caja en cada turno; donde no coincide, pide una nota.',
    draft: editable
      ? 'Es tu borrador. Donde lo que pasó no coincide con lo programado, escribe una nota.'
      : 'La está armando ' + nameOf(liquidation?.by) + '. Solo quien la armó puede editarla.',
    pending:
      'Enviada por ' +
      nameOf(liquidation?.by) +
      ' el ' +
      date(liquidation?.submittedAt) +
      '. La aprueba otro administrador que no maneje la cuenta o caja del pago.',
    paid:
      'Pagada el ' +
      paidOn +
      ' desde ' +
      sourceName(liquidation?.source) +
      '. La armó ' +
      nameOf(liquidation?.by) +
      ' y la aprobó ' +
      nameOf(liquidation?.approvedBy) +
      '.',
  }[entry.status];

  const change = (target: PayrollLine, patch: Partial<PayrollLine>) =>
    setLines((current) => current.map((line) => (line === target ? { ...line, ...patch } : line)));
  const save = (submit: boolean) =>
    void act(
      submit ? 'submit' : 'save',
      {
        from: entry.from,
        to: entry.to,
        source,
        lines,
        liquidationId: liquidation?.id,
        version: liquidation?.version,
      },
      (referenceId) => referenceId && select(referenceId),
    );
  const addDay = () => {
    const person = people.find(({ id }) => id === extraPerson);
    if (!person || lines.some((line) => line.personId === person.id && line.date === extraDate)) return;
    const amount = payrollRate(state, extraDate);
    setLines([
      ...lines,
      {
        personId: person.id,
        name: person.name,
        date: extraDate,
        worked: true,
        amount,
        defaultAmount: amount,
        note: '',
        shifts: manualShifts(amount),
      },
    ]);
  };
  const summary = [
    'Nómina · ' + rangeText(entry).toLowerCase(),
    ...groupLines(lines).map(
      ([personId, rows]) =>
        rows[0].name +
        ': ' +
        money(
          paid
            ? payments
                .filter((expense) => expense.payroll?.personId === personId && expense.status === 'approved')
                .reduce((sum, expense) => sum + expense.amount, 0)
            : payrollLineTotal(rows),
        ),
    ),
    'Total: ' + money(total),
    'Armó: ' + nameOf(liquidation?.by) + ' · Aprobó: ' + nameOf(liquidation?.approvedBy),
    'Pagada el ' + paidOn + ' desde ' + sourceName(liquidation?.source) + '.',
  ].join('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(summary);
      app.toast('Copiado. Pégalo en el grupo de administradores.');
    } catch {
      app.toast('No se pudo copiar: selecciona el texto y cópialo.');
    }
  };
  const steps = ['Borrador', 'Por aprobar', 'Pagada'];
  const step = { open: -1, due: 0, draft: 0, pending: 1, paid: 2 }[entry.status];

  return (
    <Panel className="pay-main">
      <div className="plan-week">
        <button
          className="button secondary"
          aria-label="Semana anterior"
          disabled={index <= 0}
          onClick={() => select(entries[index - 1].key)}
        >
          ←
        </button>
        <div className="plan-week-title">
          <h2>{rangeText(entry)}</h2>
          <Badge tone={meta.tone}>{meta.text}</Badge>
        </div>
        <button
          className="button secondary"
          aria-label="Semana siguiente"
          disabled={index >= entries.length - 1}
          onClick={() => select(entries[index + 1].key)}
        >
          →
        </button>
      </div>
      <p className="pay-intro">{intro}</p>
      <div className="pay-kpis">
        {kpis.map(([label, value, warn]) => (
          <div key={label} className={'pay-kpi' + (warn ? ' warn' : '')}>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      {stale && (
        <div className="notice warning">
          <p>
            La semana cambió mientras la tenías abierta: otro administrador la republicó o terminó un turno.
          </p>
          <button
            className="button secondary small"
            onClick={() => setLines((current) => withLatest(current, latest!))}
          >
            Actualizar con lo último
          </button>
        </div>
      )}
      {entry.status === 'draft' && liquidation?.rejections.at(-1) && (
        <p className="notice warning">
          {nameOf(liquidation.rejections.at(-1)!.by)} la devolvió: «{liquidation.rejections.at(-1)!.reason}»
        </p>
      )}
      {closedDays.map((day) => (
        <p key={day.date} className="pay-closed">
          {dateLabel(day.date).charAt(0).toUpperCase() + dateLabel(day.date).slice(1)}: no se abrió
          {day.reason ? ' (' + day.reason + ')' : ''}.
        </p>
      ))}
      {!lines.length && (
        <Empty
          title={entry.status === 'open' ? 'Todavía no hay turnos publicados' : 'Sin días para liquidar'}
          description={
            entry.status === 'open' ? 'Publica la semana en Programación para ver el estimado.' : undefined
          }
        />
      )}
      {groupLines(lines).map(([personId, rows]) => {
        const days = rows.filter((line) => line.worked && line.amount > 0).length;
        return (
          <section key={personId} className="pay-person">
            <header>
              <i style={{ background: colors[personId] ?? '#5e6f6b' }} aria-hidden="true" />
              <h3>{rows[0].name}</h3>
              <span>
                {entry.status === 'open'
                  ? rows.length + (rows.length === 1 ? ' día con turno' : ' días con turno')
                  : days + (days === 1 ? ' día con pago' : ' días con pago')}
              </span>
              <strong>{money(payrollLineTotal(rows))}</strong>
            </header>
            <div className="pay-lines" role="table" aria-label={'Días de ' + rows[0].name}>
              <div className="pay-line pay-head" role="row">
                <span role="columnheader">Día</span>
                <span role="columnheader">Programado</span>
                <span role="columnheader">Lo que pasó</span>
                <span role="columnheader">Valor</span>
                <span role="columnheader">Nota</span>
              </div>
              {rows
                .toSorted((a, b) => a.date.localeCompare(b.date))
                .map((line) => {
                  const label = rows[0].name + ' · ' + shortDay(line.date);
                  const required = noteRequired(line);
                  return (
                    <div
                      key={line.date}
                      role="row"
                      className={'pay-line' + (required && entry.status !== 'open' ? ' needs' : '')}
                    >
                      <span role="cell" className="pay-day">
                        {shortDay(line.date)}
                      </span>
                      <span role="cell" className="pay-plan">
                        {(line.shifts ?? []).map((shift, position) => (
                          <span key={position}>{shift.plan}</span>
                        ))}
                      </span>
                      <span role="cell" className="pay-real">
                        {(line.shifts ?? []).map((shift, position) => (
                          <span key={position}>
                            <Badge tone={shiftTone[shift.status]}>{statusLabels[shift.status]}</Badge>{' '}
                            {shift.text}
                          </span>
                        ))}
                      </span>
                      <span role="cell" className="pay-value">
                        {editable ? (
                          <MoneyInput
                            ariaLabel={'Valor · ' + label}
                            amount={line.amount}
                            preview={false}
                            onChange={(_text, amount) =>
                              change(line, { amount: amount ?? 0, worked: (amount ?? 0) > 0 })
                            }
                          />
                        ) : (
                          <strong>{money(line.worked ? line.amount : 0)}</strong>
                        )}
                        {differs(line) && entry.status !== 'open' && (
                          <small>Sugerido {money(line.defaultAmount)}</small>
                        )}
                      </span>
                      <span role="cell" className="pay-note">
                        {editable ? (
                          <input
                            aria-label={'Nota · ' + label}
                            value={line.note}
                            maxLength={300}
                            placeholder={required ? 'Obligatoria' : 'Opcional'}
                            className={required && !line.note.trim() ? 'missing' : ''}
                            onChange={(event) => change(line, { note: event.target.value })}
                          />
                        ) : (
                          line.note
                        )}
                      </span>
                    </div>
                  );
                })}
            </div>
          </section>
        );
      })}

      {editable && (
        <div className="pay-add">
          <label className="field">
            Agregar un día de
            <select value={extraPerson} onChange={(event) => setExtraPerson(event.target.value)}>
              <option value="">Selecciona una persona</option>
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Día
            <select value={extraDate} onChange={(event) => setExtraDate(event.target.value)}>
              {weekDates(entry.from)
                .filter((day) => day <= entry.to)
                .map((day) => (
                  <option key={day} value={day}>
                    {dateLabel(day)}
                  </option>
                ))}
            </select>
          </label>
          <button
            className="button secondary"
            disabled={
              !extraPerson || lines.some((line) => line.personId === extraPerson && line.date === extraDate)
            }
            onClick={addDay}
          >
            Agregar día
          </button>
        </div>
      )}

      {entry.status !== 'open' && (
        <footer className="pay-footer">
          <ol className="pay-steps" aria-label="Estado de la liquidación">
            {steps.map((label, position) => (
              <li
                key={label}
                className={position < step ? 'done' : position === step ? 'current' : ''}
                aria-current={position === step ? 'step' : undefined}
              >
                {label}
              </li>
            ))}
          </ol>
          {editable && (
            <div className="fields-form">
              <label className="field">
                Se paga desde
                <select value={source} onChange={(event) => setSource(event.target.value)}>
                  <option value="">Selecciona una cuenta o caja</option>
                  {sources.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                  {source && !sources.some(({ id }) => id === source) && (
                    <option value={source}>Origen ya no disponible</option>
                  )}
                </select>
              </label>
              <p className="plan-muted">
                {running
                  ? 'Espera a que termine el último turno y se cierre la caja para enviar la liquidación.'
                  : missingNotes
                    ? 'Faltan ' +
                      missingNotes +
                      (missingNotes === 1 ? ' nota' : ' notas') +
                      ' donde lo que pasó o el valor no coincide con lo programado.'
                    : 'Lista para enviar. La aprueba otro administrador.'}
              </p>
              <ErrorMessage error={error} />
              <div className="button-row">
                <button className="button secondary" disabled={disabled} onClick={() => save(false)}>
                  Guardar borrador
                </button>
                <button
                  className="button primary"
                  disabled={
                    disabled ||
                    stale ||
                    running ||
                    missingNotes > 0 ||
                    !total ||
                    !sources.some(({ id }) => id === source)
                  }
                  onClick={() => save(true)}
                >
                  Enviar para aprobación
                </button>
              </div>
            </div>
          )}
          {liquidation && entry.status === 'pending' && <PayrollDecision liquidation={liquidation} />}
          {paid && (
            <div className="pay-paid">
              <h3>Comprobantes</h3>
              <p className="plan-muted">Cada comprobante va solo a su persona.</p>
              <ul>
                {payments.map((expense) => (
                  <li key={expense.id}>
                    <span>
                      {expense.supplier} ·{' '}
                      {expense.status === 'approved' ? money(expense.amount) : 'Pago anulado'}
                    </span>
                    <span className="button-row">
                      {expense.status === 'approved' && <Receipt expense={expense} />}
                      <ExpenseCorrectionActions expense={expense} />
                    </span>
                  </li>
                ))}
              </ul>
              <h3>Resumen para los administradores</h3>
              <pre className="pay-summary">{summary}</pre>
              <button className="button secondary small" onClick={() => void copy()}>
                Copiar texto
              </button>
            </div>
          )}
        </footer>
      )}
    </Panel>
  );
}
