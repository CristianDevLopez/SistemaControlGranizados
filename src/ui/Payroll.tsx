import { useState } from 'react';
import { addDays, businessDay, periodStart } from '../domain/business-date.ts';
import {
  ownPayrollSchedule,
  payrollData,
  payrollPeople,
  type OwnPayrollSchedule,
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
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, money, MoneyInput, Panel } from './components.tsx';
import { dateLabel, ErrorMessage, PayrollLiquidations, usePayrollActions } from './PayrollLiquidation.tsx';
import { PayrollPlanner, weekTitle } from './PayrollPlanner.tsx';
import { SchedulePoster } from './SchedulePoster.tsx';

export { PayrollApproval } from './PayrollLiquidation.tsx';

const dayFormat = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'UTC',
  weekday: 'long',
  month: 'short',
  day: 'numeric',
});
const dayLabel = (value: string) => dayFormat.format(new Date(value + 'T12:00:00Z'));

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
      <OwnPayments payments={own.payments ?? []} />
    </div>
  );
}

/** Pagos de la propia persona: solo lo suyo, con el detalle de cada día. */
function OwnPayments({ payments }: { payments: NonNullable<OwnPayrollSchedule['payments']> }) {
  return (
    <Panel title="Mis pagos">
      {payments.length ? (
        <ul className="my-payments">
          {payments.map((payment) => (
            <li key={payment.liquidationId + payment.paidOn}>
              <details>
                <summary>
                  <span>
                    <strong>{weekTitle(payment.from)}</strong>
                    <small>Pagado el {dateLabel(payment.paidOn)}</small>
                  </span>
                  <strong>{money(payment.total)}</strong>
                </summary>
                <ul>
                  {payment.days.map((day) => (
                    <li key={day.date}>
                      <span>{dateLabel(day.date)}</span>
                      <span>{money(day.amount)}</span>
                      {day.note && <small>{day.note}</small>}
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      ) : (
        <Empty
          title="Todavía no hay pagos"
          description="Te salen aquí cuando un administrador aprueba la nómina."
        />
      )}
    </Panel>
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

export function PayrollPage() {
  const { actor } = useApp().data!;
  const [tab, setTab] = useState<'schedule' | 'payments' | 'settings'>('schedule');
  if (actor.role !== 'admin') return null;
  return (
    <div className="page-stack">
      <div className="page-toolbar">
        <h2>Nómina</h2>
      </div>
      <div className="button-row">
        {(
          [
            ['schedule', 'Programación'],
            ['payments', 'Liquidación'],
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
      {tab === 'payments' && <PayrollLiquidations />}
    </div>
  );
}
