import { useState } from 'react';
import { Plus } from 'lucide-react';
import { addDays, periodStart, rangeError } from '../domain/business-date.ts';
import { goalDates } from '../domain/goals.ts';
import { operatingDay } from '../domain/operating-day.ts';
import type { Goal, GoalTerms } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import {
  Badge,
  calendarDate,
  date,
  Empty,
  FieldsForm,
  Modal,
  money,
  Panel,
  type Field,
} from './components.tsx';

function describeGoal(goal: GoalTerms) {
  return `${goal.period === 'week' ? 'Semanal' : 'Mensual'} · ${goal.cups} vasos · ${money(goal.amount)}${goal.repeatWeekly ? ' · Repite cada semana' : ''}`;
}

function validity(goal: GoalTerms) {
  const { from, to } = goalDates(goal);
  return `${calendarDate(from)} — ${calendarDate(to)}`;
}

function GoalForm({ goal, onClose }: { goal?: Goal; onClose: () => void }) {
  const app = useApp();
  const [period, setPeriod] = useState(goal?.period ?? 'week');
  const monday = periodStart(operatingDay(app.data!.state.settings[0]), 'week');
  const { from, to } = goal ? goalDates(goal) : { from: monday, to: addDays(monday, 6) };
  const fields: Field[] = [
    {
      name: 'period',
      label: 'Período',
      type: 'select',
      required: true,
      value: period,
      options: [
        { value: 'week', label: 'Semanal' },
        { value: 'month', label: 'Mensual' },
      ],
    },
    { name: 'from', label: 'Desde (día operativo)', type: 'date', value: from, required: true },
    { name: 'to', label: 'Hasta (día operativo, incluido)', type: 'date', value: to, required: true },
    {
      name: 'cups',
      label: 'Meta en vasos',
      type: 'number',
      min: 0,
      max: 1000000,
      value: goal?.cups,
      required: true,
    },
    { name: 'amount', label: 'Meta en pesos', type: 'money', min: 0, value: goal?.amount, required: true },
  ];
  if (period === 'week')
    fields.push({
      name: 'repeatWeekly',
      label: 'Repetir cada semana',
      type: 'checkbox',
      value: goal?.repeatWeekly,
      hint: 'Elige un lunes y su domingo. La meta se aplica cada semana hasta que la archives.',
    });
  return (
    <Modal title={goal ? 'Editar meta' : 'Crear meta'} onClose={onClose}>
      <FieldsForm
        fields={fields}
        onValuesChange={(values) => setPeriod(values.period)}
        onCancel={onClose}
        onSubmit={async (values) => {
          const error = rangeError({ from: values.from, to: values.to });
          if (error) throw new Error(error);
          await app.run('save_goal', {
            ...(goal && { goalId: goal.id, goalRevision: goal.history?.length ?? 0 }),
            period: values.period,
            startsAt: values.from + 'T00:00:00-05:00',
            endsAt: addDays(values.to, 1) + 'T00:00:00-05:00',
            cups: values.cups,
            amount: values.amount,
            repeatWeekly: values.period === 'week' && values.repeatWeekly === true,
          });
          app.toast(goal ? 'Meta actualizada.' : 'Meta creada.');
          onClose();
        }}
      />
    </Modal>
  );
}

export function GoalsPanel() {
  const app = useApp();
  const { state, profiles } = app.data!;
  const [dialog, setDialog] = useState<{ action: 'edit'; goal?: Goal } | { action: 'archive'; goal: Goal }>();
  const name = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? 'Usuario archivado';
  const close = () => setDialog(undefined);
  const goals = [...state.goals].sort(
    (a, b) => Number(!!a.archive) - Number(!!b.archive) || b.startsAt.localeCompare(a.startsAt),
  );
  return (
    <Panel
      title="Metas de ventas"
      action={
        <button className="button primary small" onClick={() => setDialog({ action: 'edit' })}>
          <Plus size={16} /> Crear meta
        </button>
      }
    >
      {goals.map((goal) => (
        <article className="goal-card" key={goal.id}>
          <h3>Meta {goal.period === 'week' ? 'semanal' : 'mensual'}</h3>
          <p>{describeGoal(goal)}</p>
          <p>{validity(goal)}</p>
          {goal.archive ? (
            <Badge>Archivada</Badge>
          ) : (
            <div className="button-row">
              <button className="button secondary small" onClick={() => setDialog({ action: 'edit', goal })}>
                Editar
              </button>
              <button
                className="button secondary small"
                onClick={() => setDialog({ action: 'archive', goal })}
              >
                Archivar
              </button>
            </div>
          )}
          <details className="dashboard-definitions">
            <summary>Historial de la meta</summary>
            <p>
              Creada por {name(goal.by)} · {date(goal.at)}
            </p>
            {goal.history?.map(({ by, at, before, after }, index) => (
              <div key={index}>
                <strong>
                  Editada por {name(by)} · {date(at)}
                </strong>
                <p>
                  Antes · {describeGoal(before)} · {validity(before)}
                </p>
                <p>
                  Después · {describeGoal(after)} · {validity(after)}
                </p>
              </div>
            ))}
            {goal.archive && (
              <p>
                Archivada por {name(goal.archive.by)} · {date(goal.archive.at)}
              </p>
            )}
          </details>
        </article>
      ))}
      {!goals.length && <Empty title="Configura la primera meta" />}
      {dialog?.action === 'edit' && <GoalForm goal={dialog.goal} onClose={close} />}
      {dialog?.action === 'archive' && (
        <Modal title="Archivar meta" onClose={close}>
          <FieldsForm
            fields={[]}
            submit="Archivar meta"
            onCancel={close}
            onSubmit={async () => {
              await app.run('save_goal', {
                action: 'archive',
                goalId: dialog.goal.id,
                goalRevision: dialog.goal.history?.length ?? 0,
              });
              app.toast('Meta archivada.');
              close();
            }}
          >
            <p>La meta se retirará de Hoy y Ventas. Puedes consultar su historial en Configuración.</p>
          </FieldsForm>
        </Modal>
      )}
    </Panel>
  );
}
