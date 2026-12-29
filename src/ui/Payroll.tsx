import { useState } from 'react';
import { addDays, businessDay, periodStart, rangeError } from '../domain/business-date.ts';
import {
  ownPayrollSchedule,
  payrollData,
  payrollLineTotal,
  payrollPeople,
  payrollProposal,
  payrollRate,
  payrollReviewAllowed,
  scheduledPayrollLines,
  validatePayroll,
  type PayrollDay,
  type PayrollLine,
  type PayrollLiquidation,
} from '../domain/payroll.ts';
import {
  dayName,
  kindLabels,
  rangeLabel,
  shiftSpan,
  shiftTemplate,
  timeLabel,
  type OwnWeek,
  type ShiftTemplate,
} from '../domain/payroll-plan.ts';
import { profitSource } from '../domain/profit-distributions.ts';
import { csv, downloadFile } from '../lib/export.ts';
import { payrollExportRows, payrollReceipt } from '../lib/payroll-files.ts';
import { useApp } from '../lib/store.tsx';
import type { Expense } from '../domain/types.ts';
import { Badge, date, Empty, Modal, money, MoneyInput, Panel } from './components.tsx';
import { ExpenseCorrectionActions } from './ExpenseCorrections.tsx';
import { PayrollPlanner, weekTitle } from './PayrollPlanner.tsx';
import { SchedulePoster } from './SchedulePoster.tsx';

const dayFormat = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'UTC',
  weekday: 'long',
  month: 'short',
  day: 'numeric',
});
const dayLabel = (value: string) => dayFormat.format(new Date(value + 'T12:00:00Z'));

function groupLines(lines: PayrollLine[]) {
  const groups = new Map<string, PayrollLine[]>();
  for (const line of lines) {
    const group = groups.get(line.personId);
    if (group) group.push(line);
    else groups.set(line.personId, [line]);
  }
  return groups;
}

function usePayrollActions() {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (action: string, payload: Record<string, unknown>, done?: () => void) => {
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
      done?.();
    } catch (issue) {
      setError((issue as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { act, disabled: busy || !app.online, error };
}

function ErrorMessage({ error }: { error: string }) {
  return error ? (
    <p className="form-error" role="alert">
      {error}
    </p>
  ) : null;
}

function OwnWeekPanel({
  plan,
  title,
  personId,
  today,
}: {
  plan: OwnWeek;
  title: string;
  personId: string;
  today: string;
}) {
  const [poster, setPoster] = useState(false);
  const mine = plan.days.flatMap((day) =>
    day.shifts
      .filter((shift) => shift.personId === personId)
      .map((shift) => {
        const [start, end] = shiftSpan(shift);
        const partner = day.shifts.find((other) => {
          if (other.personId === personId || other.kind === shift.kind) return false;
          const [a, b] = shiftSpan(other);
          return Math.min(b, end) > Math.max(a, start);
        });
        const closes = !day.shifts.some((other) => shiftSpan(other)[1] > end);
        const handoff = partner && timeLabel(shift.kind === 'morning' ? partner.start : shift.start);
        const detail =
          shift.kind === 'morning'
            ? partner
              ? 'Te recibe ' + partner.name + ' a las ' + handoff
              : 'Abres tú'
            : (partner ? 'Recibes de ' + partner.name + ' a las ' + handoff : 'Abres tú') +
              (closes ? ' · cierras tú' : '');
        return { day, shift, detail };
      }),
  );
  const gone = plan.changed.filter((date) => !mine.some((item) => item.day.date === date));
  return (
    <Panel title={title + ' · ' + weekTitle(plan.week).replace('Semana del ', '')}>
      <div className="plan-side-body my-week">
        {plan.changed.length > 0 && (
          <p className="notice warning" role="status">
            Cambió tu horario
            {mine.some((item) => plan.changed.includes(item.day.date)) &&
              ': revisa ' +
                [
                  ...new Set(
                    mine
                      .filter((item) => plan.changed.includes(item.day.date))
                      .map((item) => 'el ' + dayName(item.day.date)),
                  ),
                ].join(', ')}
            {gone.length > 0 && '. Ya no trabajas ' + gone.map((date) => 'el ' + dayName(date)).join(', ')}.
          </p>
        )}
        {mine.length ? (
          <ul className="my-shifts">
            {mine.map(({ day, shift, detail }) => (
              <li key={day.date + shift.kind + shift.start} className={day.date === today ? 'is-today' : ''}>
                <span className="my-date">
                  <b>{Number(day.date.slice(8))}</b>
                  {dayName(day.date).slice(0, 3)}
                </span>
                <span className="my-text">
                  <strong>
                    <i className={shift.kind} />
                    {kindLabels[shift.kind]} · {rangeLabel(shift)}
                  </strong>
                  <small>{detail}</small>
                </span>
                {plan.changed.includes(day.date) ? (
                  <Badge tone="orange">Cambió</Badge>
                ) : day.reason ? (
                  <Badge tone="red">{day.reason}</Badge>
                ) : (
                  day.date === today && <Badge tone="green">Hoy</Badge>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="plan-muted">Esta semana no tienes turnos.</p>
        )}
        <button className="button secondary full" onClick={() => setPoster(true)}>
          Ver el cartel de la semana
        </button>
      </div>
      {poster && <SchedulePoster week={plan} onClose={() => setPoster(false)} />}
    </Panel>
  );
}

export function MySchedule() {
  const { state, actor, serverAt } = useApp().data!;
  const today = businessDay(serverAt);
  const week = periodStart(today, 'week');
  const own = ownPayrollSchedule(state, actor.id);
  return (
    <div className="page-stack">
      <h2>Mi horario</h2>
      {['Esta semana', 'Próxima semana'].map((title, index) => {
        const start = addDays(week, index * 7);
        const plan = own.weeks?.find((item) => item.week === start);
        if (plan)
          return <OwnWeekPanel key={title} plan={plan} title={title} personId={actor.id} today={today} />;
        const days = own.days
          .filter((day) => day.date >= start && day.date <= addDays(start, 6))
          .toSorted((a, b) => a.date.localeCompare(b.date));
        return (
          <Panel key={title} title={title}>
            {days.length ? (
              <ul>
                {days.map((day) => (
                  <li key={day.date}>
                    {dayLabel(day.date)} · {day.scheduled ? 'Programado' : 'Ya no estás programado'}{' '}
                    {day.changed && <Badge tone="orange">Cambió</Badge>}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty
                title={index ? 'Todavía no está publicada' : 'Sin turnos publicados'}
                description="Te sale aquí cuando un administrador publique la semana."
              />
            )}
          </Panel>
        );
      })}
    </div>
  );
}

const templateDays = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
function PayrollTemplate() {
  const { state } = useApp().data!;
  const { act, disabled, error } = usePayrollActions();
  const [template, setTemplate] = useState<ShiftTemplate>(() =>
    structuredClone(shiftTemplate(payrollData(state))),
  );
  const change = (
    kind: keyof ShiftTemplate,
    index: number,
    value: Partial<ShiftTemplate['morning'][number]>,
  ) =>
    setTemplate({
      ...template,
      [kind]: template[kind].map((slot, i) => (i === index ? { ...slot, ...value } : slot)),
    });
  return (
    <Panel title="Horarios y valores de cada turno">
      <div className="plan-side-body">
        <div className="table-wrap">
          <table className="plan-template">
            <thead>
              <tr>
                <th scope="col" rowSpan={2}>
                  Día
                </th>
                <th scope="colgroup" colSpan={3}>
                  Mañana
                </th>
                <th scope="colgroup" colSpan={3}>
                  Noche
                </th>
              </tr>
              <tr>
                {['Entra', 'Sale', 'Valor', 'Entra', 'Sale', 'Valor'].map((label, index) => (
                  <th key={index} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {templateDays.map((day, index) => (
                <tr key={day}>
                  <th scope="row">{day}</th>
                  {(['morning', 'night'] as const).map((kind) => (
                    <TemplateCells
                      key={kind}
                      kind={kind}
                      day={day}
                      slot={template[kind][index]}
                      onChange={(value) => change(kind, index, value)}
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="plan-muted small">
          Los cambios valen para las semanas que se publiquen después. Lo ya publicado o pagado no cambia.
        </p>
        <ErrorMessage error={error} />
        <button
          className="button secondary"
          disabled={disabled || [...template.morning, ...template.night].some((slot) => !slot.amount)}
          onClick={() => void act('template', { template })}
        >
          Guardar horarios y valores
        </button>
      </div>
    </Panel>
  );
}

function TemplateCells({
  kind,
  day,
  slot,
  onChange,
}: {
  kind: keyof ShiftTemplate;
  day: string;
  slot: ShiftTemplate['morning'][number];
  onChange: (value: Partial<ShiftTemplate['morning'][number]>) => void;
}) {
  const label = kindLabels[kind] + ' del ' + day.toLowerCase();
  return (
    <>
      {(['start', 'end'] as const).map((edge) => (
        <td key={edge}>
          <input
            type="time"
            step={900}
            aria-label={(edge === 'start' ? 'Entra · ' : 'Sale · ') + label}
            value={slot[edge]}
            onChange={(event) =>
              /^\d{2}:\d{2}$/.test(event.target.value) && onChange({ [edge]: event.target.value })
            }
          />
        </td>
      ))}
      <td>
        <MoneyInput
          ariaLabel={'Valor · ' + label}
          amount={slot.amount}
          preview={false}
          onChange={(_text, amount) => onChange({ amount: amount ?? 0 })}
        />
      </td>
    </>
  );
}

function PayrollSettings() {
  const { state, profiles } = useApp().data!;
  const { act, disabled, error } = usePayrollActions();
  const [name, setName] = useState('');
  return (
    <Panel title="Personas">
      <div className="plan-side-body">
        <ul>
          {payrollPeople(state, profiles).map((person) => (
            <li key={person.id}>
              {person.name} · {person.active ? 'Activa' : 'Inactiva'}{' '}
              <button
                className="text-button"
                disabled={disabled}
                onClick={() =>
                  void act('person', {
                    personId: person.id,
                    active: !person.active,
                  })
                }
              >
                {person.active ? 'Inactivar' : 'Activar'}
              </button>
            </li>
          ))}
        </ul>
        <form
          className="button-row"
          onSubmit={(event) => {
            event.preventDefault();
            void act('person', { name }, () => setName(''));
          }}
        >
          <label className="field">
            Nombre de la persona sin usuario
            <input value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} />
          </label>
          <button className="button secondary" disabled={disabled || !name.trim()}>
            Agregar persona
          </button>
        </form>
        <ErrorMessage error={error} />
      </div>
    </Panel>
  );
}

type EditDay = Pick<PayrollDay, 'worked' | 'amount' | 'note'>;
function PayDayInputs({ line, onChange }: { line: PayrollDay; onChange: (value: Partial<EditDay>) => void }) {
  return (
    <>
      <td>
        <label>
          <input
            type="checkbox"
            checked={line.worked}
            onChange={(event) => onChange({ worked: event.target.checked })}
          />{' '}
          Trabajó
        </label>
      </td>
      <td>
        <MoneyInput
          ariaLabel={'Valor del ' + line.date}
          amount={line.amount}
          onChange={(_text, amount) => onChange({ amount: amount ?? 0 })}
        />
        {line.worked && line.amount !== line.defaultAmount && (
          <small>Sugerido {money(line.defaultAmount)}</small>
        )}
      </td>
      <td>
        <input
          aria-label={'Nota del ' + line.date}
          value={line.note}
          maxLength={300}
          onChange={(event) => onChange({ note: event.target.value })}
        />
      </td>
    </>
  );
}

function LiquidationEditor({ entry, close }: { entry?: PayrollLiquidation; close: () => void }) {
  const { state, profiles, serverAt } = useApp().data!;
  const { act, disabled, error } = usePayrollActions();
  const today = businessDay(serverAt);
  const yesterday = addDays(today, -1);
  const [range, setRange] = useState(() => entry ?? payrollProposal(state, today));
  const [source, setSource] = useState(entry?.source ?? '');
  const [lines, setLines] = useState(
    () => entry?.lines ?? scheduledPayrollLines(state, profiles, range.from, range.to),
  );
  const [extraPerson, setExtraPerson] = useState('');
  const [extraDate, setExtraDate] = useState(range.from);
  const people = payrollPeople(state, profiles).filter((person) => person.active);
  const rangeIssue =
    rangeError(range) || (range.to > yesterday ? 'La liquidación puede incluir días hasta ayer.' : '');
  const total = payrollLineTotal(lines);
  const noNote = lines.some((line) => line.worked && line.amount !== line.defaultAmount && !line.note.trim());
  const invalidAmount = lines.some((line) => line.worked && !line.amount);
  const active = state.shifts.find((shift) => shift.status === 'open');
  const sources = [...state.locations.map(({ id }) => id), ...(active ? ['cash:' + active.id] : [])].flatMap(
    (id) => profitSource(state, id) ?? [],
  );
  const groups = groupLines(lines);
  const setDate = (key: 'from' | 'to', value: string) => {
    const next = { ...range, [key]: value };
    setRange(next);
    if (rangeError(next)) return;
    setLines((existing) => {
      const keep = existing.filter((day) => day.date >= next.from && day.date <= next.to);
      return [
        ...keep,
        ...scheduledPayrollLines(state, profiles, next.from, next.to, entry?.id).filter(
          (day) => !keep.some((line) => line.date === day.date && line.personId === day.personId),
        ),
      ];
    });
  };
  const save = (submit: boolean) =>
    void act(
      submit ? 'submit' : 'save',
      {
        from: range.from,
        to: range.to,
        source,
        lines,
        liquidationId: entry?.id,
        version: entry?.version,
      },
      close,
    );
  const add = () => {
    const person = people.find(({ id }) => id === extraPerson);
    if (
      !person ||
      !extraDate ||
      extraDate < range.from ||
      extraDate > range.to ||
      lines.some((line) => line.personId === extraPerson && line.date === extraDate)
    )
      return;
    const amount = payrollRate(state, extraDate);
    setLines([
      ...lines,
      {
        personId: person.id,
        name: person.name,
        date: extraDate,
        amount,
        defaultAmount: amount,
        worked: true,
        note: '',
      },
    ]);
  };
  return (
    <Modal title="Liquidar nómina" onClose={close}>
      <div className="fields-form">
        <div className="form-grid">
          <label className="field">
            Desde{' '}
            <input
              type="date"
              value={range.from}
              max={yesterday}
              onChange={(event) => setDate('from', event.target.value)}
            />
          </label>
          <label className="field">
            Hasta{' '}
            <input
              type="date"
              value={range.to}
              max={yesterday}
              onChange={(event) => setDate('to', event.target.value)}
            />
          </label>
        </div>
        {entry?.rejections.at(-1) && (
          <p className="notice warning">Devuelta a borrador · {entry.rejections.at(-1)!.reason}</p>
        )}
        {[...groups].map(([personId, rows]) => (
          <section key={personId}>
            <h3>
              {rows[0].name} · {money(payrollLineTotal(rows))}
            </h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Día</th>
                    <th>Asistencia</th>
                    <th>Valor</th>
                    <th>Nota</th>
                  </tr>
                </thead>
                <tbody>
                  {rows
                    .toSorted((a, b) => a.date.localeCompare(b.date))
                    .map((line) => (
                      <tr key={line.date}>
                        <td>{dayLabel(line.date)}</td>
                        <PayDayInputs
                          line={line}
                          onChange={(change) =>
                            setLines(lines.map((row) => (row === line ? { ...row, ...change } : row)))
                          }
                        />
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        ))}
        <div className="form-grid">
          <label className="field">
            Persona que trabajó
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
            Día trabajado
            <input
              type="date"
              value={extraDate}
              min={range.from}
              max={range.to}
              onChange={(event) => setExtraDate(event.target.value)}
            />
          </label>
          <button
            className="button secondary"
            disabled={
              !extraPerson ||
              !extraDate ||
              extraDate < range.from ||
              extraDate > range.to ||
              !!rangeIssue ||
              lines.some((line) => line.personId === extraPerson && line.date === extraDate)
            }
            onClick={add}
          >
            Agregar día
          </button>
        </div>
        <label className="field">
          Origen del pago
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
        <p>
          <strong>Total de la liquidación · {money(total)}</strong>
        </p>
        <ErrorMessage
          error={
            error ||
            rangeIssue ||
            (invalidAmount
              ? 'Ingresa un valor para cada día trabajado.'
              : noNote
                ? 'Escribe una nota por cada valor distinto al sugerido.'
                : '')
          }
        />
        <div className="button-row">
          <button
            className="button secondary"
            disabled={disabled || !!rangeIssue}
            onClick={() => save(false)}
          >
            Guardar borrador
          </button>
          <button
            className="button primary"
            disabled={
              disabled ||
              !!rangeIssue ||
              noNote ||
              invalidAmount ||
              !total ||
              !sources.some(({ id }) => id === source)
            }
            onClick={() => save(true)}
          >
            Enviar para aprobación
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function PayrollApproval({ liquidation }: { liquidation: PayrollLiquidation }) {
  const { actor, state, profiles } = useApp().data!;
  const { act, disabled, error } = usePayrollActions();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const allowed = actor.role === 'admin' && payrollReviewAllowed(state, liquidation, actor.id);
  const sourceName = liquidation.source.startsWith('cash:')
    ? 'Caja del turno'
    : (state.locations.find((item) => item.id === liquidation.source)?.name ?? 'Cuenta');
  return (
    <article className="request-card">
      <h3>
        Nómina · {liquidation.from} al {liquidation.to}
      </h3>
      <p>
        {money(payrollLineTotal(liquidation.lines))} · {sourceName}
      </p>
      <p>La aprobación registra el pago completo desde el origen elegido.</p>
      <p>
        Envió {profiles.find((person) => person.id === liquidation.by)?.name ?? 'Administrador'} ·{' '}
        {date(liquidation.submittedAt)}
      </p>
      <details>
        <summary>Revisar días y valores</summary>
        {[...groupLines(liquidation.lines)].map(([id, lines]) => (
          <div key={id}>
            <h4>
              {lines[0].name} · {money(payrollLineTotal(lines))}
            </h4>
            <ul>
              {lines
                .toSorted((a, b) => a.date.localeCompare(b.date))
                .map((line) => (
                  <li key={line.date}>
                    {dayLabel(line.date)} · {line.worked ? money(line.amount) : 'No trabajó'}
                    {line.worked && line.amount !== line.defaultAmount && (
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
      {!allowed && <p>Espera la decisión de otro administrador que pueda autorizar el pago.</p>}
      {actor.role === 'admin' && liquidation.status === 'pending' && liquidation.by !== actor.id && (
        <div className="fields-form">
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
                  void act('approve', {
                    liquidationId: liquidation.id,
                    version: liquidation.version,
                  })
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
        </div>
      )}
      <ErrorMessage error={error} />
    </article>
  );
}

function Receipt({ expense }: { expense: Expense }) {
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

export function PayrollPage() {
  const app = useApp();
  const { state, actor } = app.data!;
  const [editor, setEditor] = useState<PayrollLiquidation | 'new'>();
  const [tab, setTab] = useState<'schedule' | 'payments' | 'settings'>('schedule');
  if (actor.role !== 'admin') return null;
  const entries = payrollData(state).liquidations.toReversed();
  const exportFile = (file: 'nomina_dias' | 'nomina_liquidaciones') => {
    const columns =
      file === 'nomina_dias'
        ? ['fecha', 'persona', 'valor', 'nota', 'liquidacion']
        : ['liquidacion', 'desde', 'hasta', 'estado', 'fecha_pago', 'origen', 'total'];
    downloadFile(csv(payrollExportRows(state)[file], columns), file + '.csv', 'text/csv;charset=utf-8');
  };
  return (
    <div className="page-stack">
      <div className="page-toolbar">
        <h2>Nómina</h2>
        <button className="button primary" disabled={!app.online} onClick={() => setEditor('new')}>
          Liquidar
        </button>
      </div>
      <div className="button-row">
        {(
          [
            ['schedule', 'Programación'],
            ['payments', 'Liquidaciones'],
            ['settings', 'Configuración'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            className={'button ' + (tab === key ? 'primary' : 'secondary')}
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'schedule' && <PayrollPlanner />}
      {tab === 'settings' && (
        <>
          <PayrollTemplate />
          <PayrollSettings />
        </>
      )}
      {tab === 'payments' && (
        <Panel title="Liquidaciones">
          <div className="button-row">
            <button className="button secondary" onClick={() => exportFile('nomina_dias')}>
              Exportar días liquidados
            </button>
            <button className="button secondary" onClick={() => exportFile('nomina_liquidaciones')}>
              Exportar liquidaciones
            </button>
          </div>
          {!entries.length && <Empty title="Sin liquidaciones todavía" />}
          {entries.map((entry) =>
            entry.status === 'pending' ? (
              <PayrollApproval key={entry.id} liquidation={entry} />
            ) : (
              <article key={entry.id} className="request-card">
                <h3>
                  {entry.from} al {entry.to} · {entry.status === 'draft' ? 'Borrador' : 'Pagada'}
                </h3>
                {entry.status === 'draft' ? (
                  <>
                    <p>{money(payrollLineTotal(entry.lines))}</p>
                    {entry.by === actor.id && (
                      <button className="text-button" disabled={!app.online} onClick={() => setEditor(entry)}>
                        Editar borrador
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <p>Pago registrado el {date(entry.paidAt)}</p>
                    {state.expenses
                      .filter((expense) => expense.payroll?.liquidationId === entry.id)
                      .map((expense) => (
                        <div key={expense.id}>
                          <p>
                            {expense.supplier} ·{' '}
                            {expense.status === 'approved' ? money(expense.amount) : 'Pago anulado'}
                          </p>
                          <div className="button-row">
                            {expense.status === 'approved' && <Receipt expense={expense} />}
                            <ExpenseCorrectionActions expense={expense} />
                          </div>
                        </div>
                      ))}
                  </>
                )}
              </article>
            ),
          )}
        </Panel>
      )}
      {editor && (
        <LiquidationEditor
          entry={editor === 'new' ? undefined : editor}
          close={() => {
            setEditor(undefined);
            setTab('payments');
          }}
        />
      )}
    </div>
  );
}
