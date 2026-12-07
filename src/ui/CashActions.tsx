import { RegisterCashExpense } from './RegisterCashExpense.tsx';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { auditSelectionText } from '../domain/audit-selection.ts';
import { closingSupplyOptions } from '../domain/engine.ts';
import { Panel, Modal, FieldsForm } from './components.tsx';
import { AuditLauncher } from './OperationalAudit.tsx';
export function CashActions() {
  const app = useApp(),
    { state, actor } = app.data!,
    shift = state.shifts.find((s) => s.status === 'open');
  const [closing, setClosing] = useState(false);
  if (actor.role !== 'admin') return null;
  return (
    <div className="page-stack">
      <Panel title="Arqueos">
        <AuditLauncher />
      </Panel>
      <Panel title="Cierre">
        <button
          className="button secondary"
          disabled={!app.online || !shift || !!shift.blindClosing || !!shift.closingCountId}
          onClick={() => setClosing(true)}
        >
          Elegir artículos adicionales para el cierre
        </button>
        <p>Marca qué artículos debe contar el cajero además de los vasos y paquetes.</p>
        {!!shift?.closingSupplies?.length && (
          <p>
            Este turno contará: {auditSelectionText(state, { cash: false, items: shift.closingSupplies })}
          </p>
        )}
      </Panel>
      {shift && <RegisterCashExpense key={shift.id} shift={shift} />}
      {closing && shift && (
        <Modal title="Artículos adicionales para contar al cierre" onClose={() => setClosing(false)}>
          <FieldsForm
            fields={[
              {
                name: 'items',
                label: 'Artículos',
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
              setClosing(false);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
