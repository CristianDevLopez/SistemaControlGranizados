import { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { shiftBlocksSales } from '../domain/access.ts';
import { businessDay } from '../domain/business-date.ts';
import { auditSelectionText } from '../domain/audit-selection.ts';
import {
  auditCanCount,
  auditMomentLabels,
  auditScopeLabels,
  customAuditArticles,
} from '../domain/operational-audit.ts';
import type { AuditMoment, AuditRequest, AuditScope, AuditSelection, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, date, type Field } from './components.tsx';
import { GlobalCountDialog, globalLevelFields, globalLevelValues } from './V5Inventory.tsx';
import { duplicateSupplyIds } from '../domain/article-names.ts';

type PlannedMoment = 'surprise' | 'next_closing' | 'next_opening';
type Schedule = AuditSelection & {
  moment: PlannedMoment;
  key: string;
  scope: AuditScope;
  time?: string;
  onDate?: string;
};

export function AuditLauncher({ inventory = false }: { inventory?: boolean }) {
  const app = useApp();
  const { state, actor } = app.data!;
  const request = state.settings[0].auditRequest;
  const shift = state.shifts.find((s) => s.status === 'open');
  const count = request?.scope && auditCanCount(actor, request, shift) ? request : undefined;
  const legacyGlobal = shift?.v5GlobalStatus === 'counting' ? shift : undefined;
  const [mode, setMode] = useState<'setup' | 'count' | 'legacy'>();
  const [edit, setEdit] = useState<Schedule>();
  if (actor.role !== 'admin') return null;
  return (
    <div>
      <button
        className={inventory ? 'button inventory-action inventory-action--audit' : 'button secondary'}
        aria-describedby={inventory ? 'inventory-action-audit' : undefined}
        disabled={!app.online}
        onClick={() => setMode(count ? 'count' : legacyGlobal ? 'legacy' : 'setup')}
      >
        {inventory && <ClipboardCheck size={18} aria-hidden="true" />}
        Arqueo
      </button>
      {inventory && (
        <small id="inventory-action-audit">Inicia o programa un conteo de caja e inventario.</small>
      )}
      {!inventory && <ActiveAudit />}
      {!inventory && <ScheduledAudits onEdit={setEdit} />}
      {(mode === 'setup' || edit) && (
        <AuditSetupDialog
          key={edit?.key ?? 'new'}
          schedule={edit}
          onClose={() => {
            setMode(undefined);
            setEdit(undefined);
          }}
          onStarted={() => {
            setEdit(undefined);
            setMode('count');
          }}
          showSchedules={inventory}
          onEdit={setEdit}
        />
      )}
      {mode === 'count' && count && (
        <OperationalCountDialog key={count.id} request={count} onClose={() => setMode(undefined)} />
      )}
      {mode === 'legacy' && legacyGlobal && (
        <GlobalCountDialog shift={legacyGlobal} onClose={() => setMode(undefined)} />
      )}
    </div>
  );
}

// Un arqueo iniciado pausa las ventas. Quien lo inició lo puede quitar mientras nadie lo haya contado.
function ActiveAudit() {
  const app = useApp();
  const { state, actor } = app.data!;
  const { auditId, auditRequest: request } = state.settings[0];
  if (!auditId || !request?.scope || request.opening || request.attempts?.length) return null;
  return (
    <div className="page-stack">
      <section className="notice warning">
        <p>
          En curso · {auditMomentLabels[request.moment ?? 'in_shift']} · {auditScopeLabels[request.scope]} ·{' '}
          {date(request.at)}
        </p>
        <p>Mientras nadie lo cuente, la caja no vende por la app.</p>
        {request.by === actor.id ? <RemoveAuditButton /> : <p>Solo quien lo inició lo puede quitar.</p>}
      </section>
    </div>
  );
}

/** Botón Quitar arqueo: solo para quien inició el arqueo y mientras nadie lo haya contado. */
export function RemoveAuditButton() {
  const app = useApp();
  const { state, actor } = app.data!;
  const { auditId, auditRequest: request } = state.settings[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!auditId || !request?.scope || request.opening || request.attempts?.length || request.by !== actor.id)
    return null;
  return (
    <>
      <div className="button-row">
        <button
          className="text-button"
          disabled={!app.online || busy}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              const result = await app.run(
                'start_audit',
                { cancelActive: true, auditId },
                { onlineOnly: true },
              );
              app.toast(result.message);
            } catch (failure) {
              setError((failure as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Quitar arqueo
        </button>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function scheduledAudits(state: State): Schedule[] {
  const {
    scheduledSurpriseAudit: surprise,
    nextClosingAudit: closing,
    nextOpeningAudit: opening,
  } = state.settings[0];
  return [
    ...(surprise
      ? [
          {
            ...surprise.selection,
            moment: 'surprise' as const,
            key: surprise.id,
            scope: surprise.scope ?? ('custom' as const),
            time: surprise.at,
          },
        ]
      : []),
    ...(closing
      ? [
          {
            ...closing,
            moment: 'next_closing' as const,
            key: closing.id ?? closing.at,
            scope: closing.scope ?? ('default' as const),
          },
        ]
      : []),
    ...(opening
      ? [
          {
            ...opening,
            moment: 'next_opening' as const,
            key: opening.id ?? opening.at,
            scope:
              opening.scope ?? (opening.global ? 'global' : opening.mode === 'full' ? 'default' : 'custom'),
          } satisfies Schedule,
        ]
      : []),
  ];
}

function ScheduledAudits({ onEdit }: { onEdit: (schedule: Schedule) => void }) {
  const app = useApp();
  const { state } = app.data!;
  const schedules = scheduledAudits(state);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!schedules.length) return null;
  return (
    <div className="page-stack">
      {schedules.map((schedule) => (
        <section className="notice info" key={schedule.key}>
          <p>
            Programado · {auditMomentLabels[schedule.moment]} · {auditScopeLabels[schedule.scope]}
            {schedule.time && ' · ' + date(schedule.time)}
            {schedule.time && businessDay(schedule.time) < businessDay() && ' · Vencido'}
            {schedule.onDate && ' · ' + schedule.onDate}
          </p>
          {schedule.scope === 'custom' && <p>{auditSelectionText(state, schedule)}</p>}
          <div className="button-row">
            <button className="text-button" disabled={!app.online || busy} onClick={() => onEdit(schedule)}>
              Editar
            </button>
            <button
              className="text-button"
              disabled={!app.online || busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  const result = await app.run(
                    'start_audit',
                    {
                      when: schedule.moment,
                      expectedScheduleId: schedule.key,
                      cancel: true,
                    },
                    { onlineOnly: true },
                  );
                  app.toast(result.message);
                } catch (error) {
                  setError((error as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Quitar
            </button>
          </div>
        </section>
      ))}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

const momentHints: Record<AuditMoment, string> = {
  without_shift:
    'Un administrador cuenta con el último cierre y los movimientos posteriores como referencia.',
  in_shift: 'Cuenta un administrador o el cajero. Las ventas se pausan hasta que se entregue el conteo.',
  surprise: 'El cajero cuenta a ciegas a la hora elegida de hoy. Las ventas se pausan al iniciar el conteo.',
  next_closing: 'El cajero presenta el conteo solicitado al comenzar su próximo cierre.',
  next_opening: 'El cajero presenta el conteo solicitado a ciegas antes de vender.',
};

function AuditSetupDialog({
  schedule,
  onClose,
  onStarted,
  showSchedules,
  onEdit,
}: {
  schedule?: Schedule;
  onClose: () => void;
  onStarted: () => void;
  showSchedules: boolean;
  onEdit: (schedule: Schedule) => void;
}) {
  const app = useApp();
  const { state } = app.data!;
  const shift = state.shifts.find((s) => s.status === 'open');
  const canStart = !state.settings[0].auditId && !state.shifts.some((s) => s.status === 'provisional');
  const available = (moment: AuditMoment) =>
    moment === 'without_shift'
      ? canStart && !shift
      : moment === 'in_shift'
        ? canStart && !!shift && !shiftBlocksSales(shift)
        : true;
  const existing = scheduledAudits(state);
  const moments = (Object.keys(auditMomentLabels) as AuditMoment[]).filter((moment) =>
    schedule
      ? moment === schedule.moment
      : available(moment) && !existing.some((item) => item.moment === moment),
  );
  const [scope, setScope] = useState<AuditScope>(schedule?.scope ?? 'default');
  const [moment, setMoment] = useState<AuditMoment | ''>(schedule?.moment ?? moments[0] ?? '');
  const fields: Field[] = [
    {
      name: 'scope',
      label: 'Alcance',
      type: 'select',
      value: scope,
      required: true,
      options: Object.entries(auditScopeLabels).map(([value, label]) => ({ value, label })),
    },
    {
      name: 'when',
      label: 'Momento',
      type: 'select',
      value: moment,
      required: true,
      options: moments.map((value) => ({ value, label: auditMomentLabels[value] })),
    },
  ];
  const duplicates = duplicateSupplyIds(state);
  // Sin artículos retirados: un dulce sin uso o un insumo repetido sin saldo ya no se ofrece.
  const customOptions = customAuditArticles(state)
    .filter(({ id }) => !duplicates.has(id) || schedule?.items?.includes(id))
    .map(({ id, name }) => ({ value: id, label: name }));
  if (scope === 'custom')
    fields.push(
      { name: 'cash', label: 'Contar efectivo', type: 'checkbox', value: schedule?.cash ?? true },
      {
        name: 'items',
        label: 'Artículos para contar',
        hint: 'Niveles de tanques: lee con la máquina apagada. Lo mejor es pedirlos para la próxima apertura.',
        type: 'multiselect',
        value: schedule?.items?.filter((id) => customOptions.some(({ value }) => value === id)),
        options: customOptions,
      },
    );
  if (moment === 'surprise')
    fields.push({
      name: 'time',
      label: 'Hora de hoy en Colombia (HH:MM)',
      required: true,
      value:
        schedule?.time && businessDay(schedule.time) === businessDay()
          ? new Date(Date.parse(schedule.time) - 5 * 3600_000).toISOString().slice(11, 16)
          : '',
    });
  return (
    <Modal title={schedule ? 'Editar arqueo' : 'Arqueo'} onClose={onClose}>
      {!!moments.length && (
        <FieldsForm
          fields={fields}
          submit={
            moment === 'without_shift' || moment === 'in_shift' ? 'Iniciar arqueo' : 'Guardar programación'
          }
          onCancel={onClose}
          onValuesChange={(values) => {
            setScope(values.scope);
            setMoment(values.when);
          }}
          onSubmit={async ({ scope, when, items, cash, time }) => {
            const today = businessDay();
            if (
              when === 'surprise' &&
              (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
                Date.parse(today + 'T' + time + ':00-05:00') <= Date.now())
            )
              throw new Error('Escribe una hora de hoy que aún no haya pasado en formato HH:MM.');
            const result = await app.run(
              'start_audit',
              {
                scope,
                when,
                items,
                cash,
                expectedScheduleId: schedule?.key,
                ...(when === 'in_shift' && { shiftId: shift?.id }),
                ...(when === 'surprise' && { scheduledAt: today + 'T' + time + ':00-05:00' }),
              },
              { onlineOnly: true },
            );
            app.toast(result.message);
            if (when === 'in_shift' || when === 'without_shift') onStarted();
            else onClose();
          }}
        >
          {moment && <p>{momentHints[moment]}</p>}
          {scope === 'default' && (
            <p>Incluye efectivo, paquetes de vasos, vasos sueltos, bolsas selladas, neveras y coronitas.</p>
          )}
          {scope === 'global' && (
            <p className="notice warning">
              Incluye todo lo del Predeterminado, más niveles de los tanques, bolsas abiertas con resto y
              paquetes de dulces. Reserva tiempo para contar cada artículo.
            </p>
          )}
        </FieldsForm>
      )}
      {!moments.length && <p>Completa el arqueo en curso o modifica uno de los arqueos programados.</p>}
      {showSchedules && !schedule && <ScheduledAudits onEdit={onEdit} />}
    </Modal>
  );
}

export function OperationalCountDialog({ request, onClose }: { request: AuditRequest; onClose: () => void }) {
  const app = useApp();
  const { state } = app.data!;
  const attempt = request.attempts?.length ? 2 : 1;
  const checklist = request.opening ? (state.settings[0].openingChecklist ?? []) : [];
  const tanks = request.tanks ?? [];
  const bags = request.openBags ?? [];
  return (
    <Modal title={attempt === 2 ? 'Arqueo · Segundo conteo' : 'Arqueo a ciegas'} onClose={onClose}>
      <p>
        {auditMomentLabels[request.moment!]} · {auditScopeLabels[request.scope!]}
      </p>
      {tanks.length > 0 && <p>Lee los tanques con la máquina apagada.</p>}
      <FieldsForm
        key={attempt}
        fields={[
          ...checklist.map((label, index): Field => ({
            name: 'check:' + index,
            label,
            type: 'checkbox',
            required: true,
          })),
          ...(request.cash
            ? [{ name: 'cash', label: 'Efectivo contado', type: 'money', required: true } as const]
            : []),
          ...(request.countFields ?? []).map(({ id, name, unit }): Field => ({
            name: id,
            label: name + ' (' + unit + ')',
            type: 'number',
            min: 0,
            step: '1',
            required: true,
          })),
          ...globalLevelFields(tanks, bags),
          { name: 'notes', label: 'Nota del conteo', type: 'textarea' },
        ]}
        onCancel={onClose}
        submit="Enviar arqueo"
        onSubmit={async (values) => {
          const result = await app.run(
            'v4',
            {
              action: 'submit_audit',
              auditId: request.id,
              shiftId: request.shiftId,
              attempt,
              cash: values.cash,
              items: Object.fromEntries(request.items.map((key) => [key, values[key]])),
              checklist: Object.fromEntries(checklist.map((_, index) => [index, values['check:' + index]])),
              notes: values.notes,
              ...globalLevelValues(tanks, bags, values),
            },
            { onlineOnly: true },
          );
          app.toast(result.message);
          onClose();
        }}
      />
    </Modal>
  );
}
