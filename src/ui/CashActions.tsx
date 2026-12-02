import { RegisterCashExpense } from './RegisterCashExpense.tsx';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { auditSelectionText, openingAuditType } from '../domain/audit-selection.ts';
import { closingSupplyOptions } from '../domain/engine.ts';
import { shiftBlocksSales } from '../domain/access.ts';
import { Panel, Modal, FieldsForm, date } from './components.tsx';
import { OpeningAuditSetup } from './OpeningAuditSetup.tsx';
export function CashActions() {
  const app = useApp(),
    { state, actor } = app.data!,
    shift = state.shifts.find((s) => s.status === 'open'),
    settings = state.settings[0],
    opening = settings.nextOpeningAudit,
    surprise = settings.scheduledSurpriseAudit;
  const [modal, setModal] = useState<'opening' | 'surprise' | 'closing'>(),
    [error, setError] = useState('');
  const run = async (payload: Record<string, unknown>) => {
    setError('');
    try {
      const result = await app.run('start_audit', payload, { onlineOnly: true });
      app.toast(result.message);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (actor.role !== 'admin') return null;
  return (
    <div className="page-stack">
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <Panel title="Arqueos">
        <div className="action-cards">
          <section>
            <button className="button secondary" disabled={!app.online} onClick={() => setModal('opening')}>
              Programar arqueo de apertura
            </button>
            <p>
              Quien abra el próximo turno cuenta a ciegas lo que elijas, antes de vender. Si no cuadra, cuenta
              otra vez y un admin lo revisa.
            </p>
            {opening && (
              <>
                <p>
                  Programado: {openingAuditType(opening)} · {opening.onDate ?? 'Próxima apertura'} · cuenta:{' '}
                  {auditSelectionText(state, opening)}
                </p>
                <div className="button-row">
                  <button className="text-button" disabled={!app.online} onClick={() => setModal('opening')}>
                    Editar
                  </button>
                  <button
                    className="text-button"
                    disabled={!app.online}
                    onClick={() => void run({ when: 'next_opening', cancel: true })}
                  >
                    Quitar
                  </button>
                </div>
              </>
            )}
          </section>
          <section>
            <button
              className="button secondary"
              disabled={!app.online || !!surprise}
              onClick={() => setModal('surprise')}
            >
              Programar arqueo sorpresa
            </button>
            <p>
              Eliges día y hora. A esa hora la app pausa las ventas y pide contar a ciegas efectivo e
              inventario.
            </p>
            {surprise && (
              <>
                <p>
                  Programado: Arqueo sorpresa · {date(surprise.at)} · cuenta:{' '}
                  {auditSelectionText(state, surprise.selection)}
                </p>
                <div className="button-row">
                  <button className="text-button" disabled={!app.online} onClick={() => setModal('surprise')}>
                    Editar
                  </button>
                  <button
                    className="text-button"
                    disabled={!app.online}
                    onClick={() => void run({ scheduleId: surprise.id, cancel: true })}
                  >
                    Quitar
                  </button>
                </div>
              </>
            )}
          </section>
          <section>
            <button
              className="button secondary"
              disabled={!app.online || !shift || !!settings.auditId || shiftBlocksSales(shift)}
              onClick={() => void run({ shiftId: shift?.id, mode: 'full' })}
            >
              Iniciar arqueo sorpresa ahora
            </button>
            <p>
              Lo mismo, pero empieza ya en el turno abierto. Las ventas quedan en pausa hasta que se presente
              el conteo.
            </p>
          </section>
        </div>
      </Panel>
      <Panel title="Cierre">
        <button
          className="button secondary"
          disabled={!app.online || !shift || !!shift.blindClosing || !!shift.closingCountId}
          onClick={() => setModal('closing')}
        >
          Elegir insumos para el cierre
        </button>
        <p>Además de vasos y paquetes, marca qué insumos debe contar el cajero al cerrar este turno.</p>
        {!!shift?.closingSupplies?.length && (
          <p>
            Este turno contará: {auditSelectionText(state, { cash: false, items: shift.closingSupplies })}
          </p>
        )}
      </Panel>
      {shift && <RegisterCashExpense key={shift.id} shift={shift} />}
      {modal === 'opening' && <OpeningAuditSetup onClose={() => setModal(undefined)} />}
      {modal === 'surprise' && (
        <Modal
          title={surprise ? 'Editar arqueo sorpresa' : 'Programar arqueo sorpresa'}
          onClose={() => setModal(undefined)}
        >
          <FieldsForm
            fields={[
              {
                name: 'scheduledAt',
                label: 'Fecha y hora (Colombia)',
                type: 'datetime-local',
                required: true,
                value: surprise
                  ? new Date(Date.parse(surprise.at) - 5 * 3600000).toISOString().slice(0, 16)
                  : '',
              },
            ]}
            onSubmit={async (values) => {
              await app.run(
                'start_audit',
                {
                  scheduledAt: new Date(String(values.scheduledAt) + '-05:00').toISOString(),
                  ...(surprise ? { scheduleId: surprise.id } : {}),
                },
                { onlineOnly: true },
              );
              setModal(undefined);
            }}
          />
        </Modal>
      )}
      {modal === 'closing' && shift && (
        <Modal title="Insumos para contar al cierre" onClose={() => setModal(undefined)}>
          <FieldsForm
            fields={[
              {
                name: 'items',
                label: 'Insumos',
                type: 'multiselect',
                value: shift.closingSupplies ?? [],
                options: closingSupplyOptions(state).map((a) => ({
                  value: a.id,
                  label: a.name + ' (' + a.unit + ')',
                })),
              },
            ]}
            onSubmit={async (values) => {
              await app.run(
                'review_shift',
                { shiftId: shift.id, action: 'set_closing_supplies', ...values },
                { onlineOnly: true },
              );
              setModal(undefined);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
