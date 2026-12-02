import { liquidAlertOpeningIds } from '../domain/liquid-alerts.ts';
import { OpeningVoidButton } from './OpeningVoids.tsx';
import { useState } from 'react';
import { Badge, FieldsForm, Modal, Panel, date } from './components.tsx';
import { useApp } from '../lib/store.tsx';

export const liquidAlertLabels = {
  unregistered_bag: 'Se vendió más de lo que había',
  impossible_content: 'Contenido imposible',
  unexplained_week: 'Merma semanal sin explicación',
  early_bag: 'Falta líquido al abrir bolsa',
} as const;

export function LiquidAlerts() {
  const app = useApp();
  const { state, actor } = app.data!;
  const [selected, setSelected] = useState<string>();
  const alerts = state.requests.filter((request) => request.status === 'pending' && request.liquidAlert);
  if (actor.role !== 'admin' || !alerts.length) return null;
  const request = alerts.find((item) => item.id === selected);
  return (
    <>
      <Panel title="Avisos de líquido">
        <p>Revisa cada aviso por sabor. Se cierra al resolverlo o cuando llega el siguiente arqueo.</p>
        {alerts.map((item) => {
          const alert = item.liquidAlert!;
          const flavor = state.flavors.find((candidate) => candidate.id === alert.flavorId);
          return (
            <div className="list-row" key={item.id}>
              <div>
                <Badge tone="orange">{liquidAlertLabels[alert.kind]}</Badge>
                <strong>{flavor?.name ?? 'Sabor sin nombre'}</strong>
                <small>{date(item.at)} · Sistema</small>
                <p>{item.notes}</p>
              </div>
              <div className="button-row">
                {state.bags
                  .filter(
                    (b) =>
                      !b.candyLot &&
                      b.flavorId === alert.flavorId &&
                      liquidAlertOpeningIds(state, item).includes(b.id),
                  )
                  .map((b) => (
                    <OpeningVoidButton key={b.id} opening={b} />
                  ))}
                <button className="button secondary" onClick={() => setSelected(item.id)}>
                  Resolver aviso
                </button>
              </div>
            </div>
          );
        })}
      </Panel>
      {request && (
        <Modal title="Resolver aviso de líquido" onClose={() => setSelected(undefined)}>
          <p>{request.notes}</p>
          <FieldsForm
            fields={[{ name: 'notes', label: 'Nota de resolución', type: 'textarea', required: true }]}
            onSubmit={async (values) => {
              await app.run('v4', { action: 'resolve_liquid_alert', requestId: request.id, ...values });
              setSelected(undefined);
            }}
          />
        </Modal>
      )}
    </>
  );
}
