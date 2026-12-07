import {
  liquidAlertOpeningIds,
  morningReadingForAlert,
  readingForLiquidAlert,
} from '../domain/liquid-alerts.ts';
import { machineFractions, machines, openBagFractions } from '../domain/v5-inventory.ts';
import { tankZones } from '../domain/tank-levels.ts';
import { stockBalances } from '../domain/engine.ts';
import type { Request } from '../domain/types.ts';
import { OpeningVoidButton } from './OpeningVoids.tsx';
import { useState } from 'react';
import { Badge, FieldsForm, Modal, Panel, date, localDateTime, utc, type Field } from './components.tsx';
import { useApp } from '../lib/store.tsx';
import { bagRemainderLabels, legacyLevelLabels } from './TankReadings.tsx';

export const liquidAlertLabels = {
  unregistered_bag: 'Se vendió más de lo que había',
  impossible_content: 'Contenido imposible',
  unexplained_week: 'Merma semanal sin explicación',
  early_bag: 'Falta líquido al abrir bolsa',
} as const;

export function LiquidAlerts() {
  const app = useApp();
  const { state, actor } = app.data!;
  const [selected, setSelected] = useState<{ id: string; reading?: boolean }>();
  const alerts = state.requests.filter((request) => request.status === 'pending' && request.liquidAlert);
  const resolved = state.requests.filter((request) => request.liquidAlert?.reading);
  if (actor.role !== 'admin' || (!alerts.length && !resolved.length)) return null;
  const request = alerts.find((item) => item.id === selected?.id);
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
                {alert.kind === 'unregistered_bag' && (
                  <button
                    className="button secondary"
                    onClick={() => setSelected({ id: item.id, reading: true })}
                  >
                    Anotar lectura
                  </button>
                )}
                <button className="button secondary" onClick={() => setSelected({ id: item.id })}>
                  Resolver aviso
                </button>
              </div>
            </div>
          );
        })}
        {resolved.length > 0 && (
          <details>
            <summary>Avisos resueltos con lectura</summary>
            {resolved.toReversed().map((item) => {
              const alert = item.liquidAlert!;
              const reading = alert.reading!;
              const flavor = state.flavors.find((candidate) => candidate.id === alert.flavorId);
              const admin = app.data!.profiles.find((profile) => profile.id === alert.resolvedBy);
              return (
                <p key={item.id}>
                  <strong>{flavor?.name ?? 'Sabor archivado'}</strong> · Resuelto con lectura ·{' '}
                  {admin?.name ?? 'Administrador'} · {date(alert.resolvedAt ?? item.at)}. Ajuste por lectura{' '}
                  {reading.adjustmentOunces > 0 && '+'}
                  {ounces(reading.adjustmentOunces)} oz.
                  {reading.sealedCounted !== undefined &&
                    reading.sealedExpected !== undefined &&
                    reading.sealedCounted > reading.sealedExpected &&
                    ` Revisar en el próximo arqueo: se contaron ${reading.sealedCounted} bolsas selladas y se esperaban ${reading.sealedExpected}.`}
                </p>
              );
            })}
          </details>
        )}
      </Panel>
      {request && selected?.reading && (
        <AlertReading request={request} onClose={() => setSelected(undefined)} />
      )}
      {request && !selected?.reading && (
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

const ounces = (value: number) => value.toLocaleString('es-CO', { maximumFractionDigits: 2 });

export function AlertReading({ request, onClose }: { request: Request; onClose: () => void }) {
  const app = useApp();
  const { state } = app.data!;
  const flavorId = request.liquidAlert!.flavorId;
  const flavor = state.flavors.find((candidate) => candidate.id === flavorId)?.name ?? 'este sabor';
  const morning = morningReadingForAlert(state, request);
  const [mode, setMode] = useState(morning ? 'morning' : 'now');
  const [values, setValues] = useState<Record<string, string>>({});
  const configured = machines(state).filter((machine) => machine.flavorId === flavorId);
  const input = (fields: Record<string, string>) => ({
    machineZones: Object.fromEntries(configured.map((machine) => [machine.id, fields['zone:' + machine.id]])),
    machineLevels: Object.fromEntries(
      configured.map((machine) => [machine.id, fields['level:' + machine.id]]),
    ),
    openBagLevels: { [flavorId]: fields.bag },
  });
  const measuredMorning = mode === 'morning' ? morning : undefined;
  const preview = readingForLiquidAlert(
    state,
    request,
    new Date().toISOString(),
    input(values),
    measuredMorning,
  );
  const sealedExpected = stockBalances(state)['sealed_bag:' + flavorId] ?? 0;
  const fields: Field[] = [];
  if (mode === 'now') {
    for (const machine of configured) {
      const zones = tankZones(machine);
      fields.push({
        name: (zones.length ? 'zone:' : 'level:') + machine.id,
        label: 'Nivel · ' + machine.name,
        type: 'select',
        required: true,
        options: zones.length
          ? zones
          : machineFractions.map((fraction, index) => ({
              value: String(fraction),
              label: legacyLevelLabels[index],
            })),
      });
    }
    fields.push({
      name: 'bag',
      label: 'Resto de la bolsa abierta',
      type: 'select',
      required: true,
      options: openBagFractions.map((fraction, index) => ({
        value: String(fraction),
        label: bagRemainderLabels[index],
      })),
    });
  }
  if (preview?.needsSealedCount) {
    fields.push({
      name: 'sealedCount',
      label: `Hay mucho más líquido del calculado. ¿Se abrió una bolsa de ${flavor} sin registrar? Cuenten las bolsas selladas de ${flavor}.`,
      type: 'number',
      min: 0,
      max: 1000000,
      step: '1',
      required: true,
    });
    if (
      values.sealedCount !== undefined &&
      values.sealedCount !== '' &&
      Number(values.sealedCount) < sealedExpected
    )
      fields.push({
        name: 'openedAt',
        label: 'Hora aproximada de apertura',
        type: 'datetime-local',
        value: localDateTime(new Date(request.at)),
      });
  }
  return (
    <Modal title={`Anotar lectura · ${flavor}`} onClose={onClose}>
      {morning && (
        <div className="button-row">
          <button
            className={`button ${mode === 'morning' ? 'primary' : 'secondary'}`}
            onClick={() => {
              setValues({});
              setMode('morning');
            }}
          >
            Usar la lectura de la mañana
          </button>
          <button
            className={`button ${mode === 'now' ? 'primary' : 'secondary'}`}
            onClick={() => {
              setValues({});
              setMode('now');
            }}
          >
            Anotar ahora
          </button>
        </div>
      )}
      {measuredMorning && <p>Lectura recomendada · {date(measuredMorning.cutoffAt ?? measuredMorning.at)}</p>}
      <FieldsForm
        key={mode}
        fields={fields}
        submit="Guardar lectura"
        onValuesChange={setValues}
        onSubmit={async (values) => {
          await app.run(
            'v4',
            {
              action: 'liquid_alert_reading',
              requestId: request.id,
              ...(measuredMorning ? { morningCountId: measuredMorning.id } : { reading: input(values) }),
              sealedCount: values.sealedCount,
              openedAt: values.openedAt ? utc(values.openedAt) : undefined,
            },
            { onlineOnly: true },
          );
          onClose();
        }}
      >
        {preview && (
          <p className="notice info">
            Lectura {ounces(preview.ounces)} oz ± {ounces(preview.uncertaintyOunces)} oz · Esperado{' '}
            {ounces(preview.expectedOunces)} oz · Diferencia {preview.differenceOunces > 0 && '+'}
            {ounces(preview.differenceOunces)} oz
          </p>
        )}
      </FieldsForm>
    </Modal>
  );
}
