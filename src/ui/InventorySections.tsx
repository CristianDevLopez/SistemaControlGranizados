import { PurchaseOrderPanel } from './PurchaseOrderPanel.tsx';
import { V5InventorySettings } from './V5InventorySettings.tsx';
import { RecipeMatrix } from './RecipeMatrix.tsx';
import { useEffect, useState, type ReactNode } from 'react';
import { useApp } from '../lib/store.tsx';
import { V4Stock } from './V4Stock.tsx';
import { CandyPackages, LiquidPerformancePanel } from './V5Inventory.tsx';
import { InventoryLossReports } from './V4Mermas.tsx';
import { MermaMonthReport } from './MermaMonthReport.tsx';
import { OpeningHistory } from './OpeningVoids.tsx';
import { Panel, date } from './components.tsx';
import { presentations } from '../domain/v5-inventory.ts';
import { tankReadingHistory } from '../domain/tank-reading-history.ts';
import { FieldsForm, Modal } from './components.tsx';

const tabs = [
  ['openings', 'Aperturas'],
  ['balances', 'Saldos'],
  ['order', 'Pedido'],
  ['candy', 'Dulces'],
  ['loss', 'Mermas y rendimiento'],
] as const;
const subTabs = [
  ['liquid', 'Líquido y tanques'],
  ['bags', 'Bolsas selladas'],
  ['cups', 'Vasos y envases'],
  ['supplies', 'Insumos'],
] as const;

export function InventorySections({
  onCorrect,
  report,
}: {
  onCorrect: () => void;
  report: (section: string) => ReactNode;
}) {
  const { actor, state } = useApp().data!,
    key = `dexter:inventory:${actor.branchId ?? 'principal'}:${actor.id}`;
  const requestedReport = () => new URLSearchParams(window.location.hash.split('?')[1]).get('informe');
  const read = (suffix: string, allowed: readonly (readonly [string, string])[], fallback: string) => {
    try {
      const value = localStorage.getItem(key + suffix);
      return allowed.some(([k]) => k === value) ? value! : fallback;
    } catch {
      return fallback;
    }
  };
  const [tab, setTab] = useState(() => (requestedReport() ? 'loss' : read('', tabs, 'openings'))),
    [sub, setSub] = useState(() => read(':sub', subTabs, 'liquid'));
  useEffect(() => {
    const focusReport = () => {
      const report = requestedReport();
      if (!report || !['correcciones', 'reportadas', 'diferencias'].includes(report)) return;
      setTab('loss');
      requestAnimationFrame(() => {
        const section = document.getElementById(report);
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: 'start' });
      });
    };
    focusReport();
    window.addEventListener('hashchange', focusReport);
    return () => window.removeEventListener('hashchange', focusReport);
  }, []);
  const select = (value: string, isSub = false) => {
    if (isSub) setSub(value);
    else setTab(value);
    try {
      localStorage.setItem(key + (isSub ? ':sub' : ''), value);
    } catch {}
  };
  return (
    <>
      <div className="tabs" role="tablist" aria-label="Secciones de inventario">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? 'active' : ''}
            onClick={() => select(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={tabs.find(([id]) => id === tab)?.[1]}>
        {tab === 'openings' && <OpeningHistory />}
        {tab === 'balances' && (
          <>
            <div className="tabs" role="tablist" aria-label="Saldos por grupo">
              {subTabs.map(([id, label]) => (
                <button
                  key={id}
                  role="tab"
                  aria-selected={sub === id}
                  className={sub === id ? 'active' : ''}
                  onClick={() => select(id, true)}
                >
                  {label}
                </button>
              ))}
            </div>
            <V4Stock key={sub} onCorrect={onCorrect} group={sub} />
          </>
        )}
        {tab === 'order' && <PurchaseOrderPanel key={key} />}
        {tab === 'candy' && (
          <>
            <CandyPackages reportsOnly />
            <V5InventorySettings section="presentations" />
            <RecipeMatrix />
            <CandyInventoryAlerts />
          </>
        )}
        {tab === 'loss' && (
          <>
            <MermaMonthReport />
            {report('liquid')}
            <LiquidPerformancePanel state={state} />
            <InventoryLossReports />
            <TankReadingHistory />
          </>
        )}
      </div>
    </>
  );
}

export function CandyOpeningDialog({ onClose }: { onClose: () => void }) {
  const app = useApp();
  const activePresentations = presentations(app.data!.state).filter((item) => item.active);
  return (
    <Modal title="Abrir paquetes de dulces" onClose={onClose}>
      <p>Indica cuántos paquetes abriste de cada presentación.</p>
      <FieldsForm
        fields={activePresentations.map((item) => ({
          name: item.id,
          label: item.name,
          type: 'number',
          min: 0,
          max: 1000,
          step: '1',
          value: 0,
        }))}
        submit="Registrar aperturas"
        onCancel={onClose}
        onSubmit={async (values) => {
          const quantities = Object.fromEntries(Object.entries(values).filter(([, count]) => count > 0));
          if (!Object.keys(quantities).length) throw new Error('Agrega al menos un paquete.');
          const online = app.online && navigator.onLine;
          const result = await app.run(
            'v4',
            { action: 'open_candy_batch', quantities },
            { onlineOnly: online },
          );
          app.toast(online ? result.message : 'Aperturas guardadas. Pendientes de sincronizar.');
          onClose();
        }}
      />
    </Modal>
  );
}

function TankReadingHistory() {
  const { state } = useApp().data!;
  const readings = tankReadingHistory(state);
  const ounces = (n: number) => n.toLocaleString('es-CO', { maximumFractionDigits: 2 }) + ' oz';
  return (
    <Panel title="Lecturas de tanques">
      {readings.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Sabor</th>
                <th>Origen</th>
                <th>Lectura del tanque</th>
                <th>Esperado por sabor</th>
                <th>Diferencia por sabor</th>
              </tr>
            </thead>
            <tbody>
              {readings.map((r) => (
                <tr key={r.id}>
                  <td>{date(r.at)}</td>
                  <td>{state.flavors.find((f) => f.id === r.reading.flavorId)?.name ?? 'Sabor archivado'}</td>
                  <td>
                    {r.source}
                    {r.previousBagEmpty !== undefined &&
                      ` · anterior ${r.previousBagEmpty ? 'vacía' : 'no vacía'}`}
                  </td>
                  <td>
                    {ounces(r.reading.ounces)} ± {ounces(r.reading.uncertaintyOunces)}
                  </td>
                  <td>{ounces(r.expectedOunces)}</td>
                  <td>
                    {r.differenceOunces > 0 && '+'}
                    {ounces(r.differenceOunces)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>Sin lecturas registradas.</p>
      )}
    </Panel>
  );
}

function CandyInventoryAlerts() {
  const { state } = useApp().data!;
  const notices = state.notifications.filter((n) => n.type === 'rendimiento_dulces' && !n.resolved);
  return (
    <Panel title="Avisos de dulces">
      <p>
        {state.settings[0].v5?.candyAlertsEnabled
          ? 'Avisos de rendimiento habilitados.'
          : 'Avisos de rendimiento desactivados.'}
      </p>
      {notices.length ? (
        notices.map((n) => (
          <p key={n.id}>
            {date(n.at)} · {n.text}
          </p>
        ))
      ) : (
        <p>Sin avisos de dulces pendientes.</p>
      )}
    </Panel>
  );
}
