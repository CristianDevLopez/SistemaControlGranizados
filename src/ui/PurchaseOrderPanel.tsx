import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { addDays } from '../domain/business-date.ts';
import { operatingDay } from '../domain/operating-day.ts';
import {
  logisticsRules,
  orderAmounts,
  orderSuppliers,
  purchasePlan,
  purchaseHistory,
  projectPurchase,
  type PurchaseRow,
} from '../domain/purchase-plan.ts';
import { downloadLabel } from '../domain/purchase-commands.ts';
import { downloadOrders, orderFile, supplierDocuments } from '../lib/supplier-order.ts';
import { Panel, Modal, money } from './components.tsx';

const displayDay = (day: string) =>
  new Intl.DateTimeFormat('es-CO', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(day + 'T12:00:00Z'));
const number = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });
type Selected = PurchaseRow & { quantity: number };

export function OrderNotice({ onOpen }: { onOpen: () => void }) {
  const { state, actor } = useApp().data!;
  const today = operatingDay(state.settings[0]);
  const plan = useMemo(
    () => (actor.role === 'admin' ? purchasePlan(state, new Date().toISOString()) : null),
    [state, actor.role, today],
  );
  if (!plan?.firstOrder || plan.firstOrder > addDays(today, 3)) return null;
  return (
    <div className="notice warning">
      Pedir antes del {displayDay(plan.firstOrder)} ·{' '}
      <button className="text-button" onClick={onOpen}>
        Ver Pedido
      </button>
    </div>
  );
}

function DownloadDialog({ rows, day, onClose }: { rows: Selected[]; day: string; onClose: () => void }) {
  const app = useApp(),
    { state, actor } = app.data!;
  const suppliers = orderSuppliers(state);
  const [selected, select] = useState(''),
    [format, setFormat] = useState<'pdf' | 'png'>('pdf'),
    [note, setNote] = useState('');
  const [ready, setReady] = useState<{
    files: File[];
    items: { id: string; supplierId: string; quantity: number }[];
  }>();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const committed = useRef(false);
  useEffect(() => {
    let active = true;
    setReady(undefined);
    setError('');
    async function prepare() {
      const docs = supplierDocuments(rows, suppliers, selected, day, note);
      if (!docs.length) throw new Error('Este proveedor no tiene artículos para pedir.');
      const files = await Promise.all(docs.map((d) => orderFile(d, format)));
      const items = rows
        .filter((r) => r.quantity > 0 && (!selected || r.supplierId === selected))
        .map(({ id, supplierId, quantity }) => ({ id, supplierId, quantity }));
      if (active) setReady({ files, items });
    }
    if (actor.role === 'admin') void prepare().catch((e) => active && setError(e.message));
    return () => {
      active = false;
    };
  }, [actor.role, rows, suppliers, selected, day, note, format]);
  const canShare =
    !!ready && typeof navigator.canShare === 'function' && navigator.canShare({ files: ready.files });
  async function deliver(share: boolean) {
    if (!ready || busy || actor.role !== 'admin') return;
    setBusy(true);
    setError('');
    try {
      if (!committed.current) {
        if (share) await navigator.share({ files: ready.files });
        else await downloadOrders(ready.files);
        committed.current = true;
      }
      await app.run('v4', { action: 'purchase_download', items: ready.items });
      app.toast('Pedido registrado en el historial.');
      onClose();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Descargar pedido" onClose={onClose}>
      <fieldset className="fields-form" disabled={busy || committed.current}>
        <label>
          Proveedor
          <select value={selected} onChange={(e) => select(e.target.value)}>
            <option value="">Uno por proveedor</option>
            {suppliers.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Formato
          <select value={format} onChange={(e) => setFormat(e.target.value as 'pdf' | 'png')}>
            <option value="pdf">PDF de una página</option>
            <option value="png">Imagen PNG</option>
          </select>
        </label>
        <label>
          Nota para el proveedor (opcional)
          <textarea maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {!ready && !error && <p role="status">Preparando documento…</p>}
      <div className="actions">
        <button className="button primary" disabled={!ready || busy} onClick={() => void deliver(false)}>
          {committed.current ? 'Registrar descarga' : 'Descargar'}
        </button>
        {canShare && !committed.current && (
          <button className="button secondary" disabled={busy} onClick={() => void deliver(true)}>
            Compartir
          </button>
        )}
      </div>
    </Modal>
  );
}

export function PurchaseOrderPanel() {
  const { state, actor } = useApp().data!;
  const [horizon, setHorizon] = useState(44),
    [manual, setManual] = useState<Record<string, string>>({}),
    [exportRows, setExportRows] = useState<Selected[]>();
  const today = operatingDay(state.settings[0]);
  const inputs = useMemo(
    () => (actor.role === 'admin' ? purchaseHistory(state, new Date().toISOString()) : null),
    [state, actor.role, today],
  );
  const plan = useMemo(() => (inputs ? projectPurchase(inputs, horizon) : null), [inputs, horizon]);
  if (!plan) return null;
  const values: Record<string, number> = {},
    invalid = new Set<string>();
  for (const r of plan.rows) {
    if (manual[r.id] === undefined) continue;
    const n = Number(manual[r.id]);
    if (manual[r.id].trim() === '' || !Number.isSafeInteger(n) || n < 0 || n % r.multiple !== 0)
      invalid.add(r.id);
    else values[r.id] = n;
  }
  const amounts = orderAmounts(plan.rows, values, logisticsRules(state));
  const history = state.audit
    .filter((a) => a.purchaseDownloads?.length)
    .sort((a, b) => b.at.localeCompare(a.at));
  return (
    <>
      <Panel
        title="Pedido"
        action={
          <button
            className="button primary"
            disabled={invalid.size > 0 || !amounts.selected.some((r) => r.quantity > 0)}
            onClick={() => setExportRows(amounts.selected)}
          >
            Descargar pedido
          </button>
        }
      >
        {plan.firstOrder && (
          <p>
            <strong>Próximo pedido: antes del {displayDay(plan.firstOrder)}</strong>
          </p>
        )}
        {plan.local.length > 0 && (
          <p className="notice warning">Comprar en Tarazá: {plan.local.join(', ')}</p>
        )}
        <label>
          Que este pedido alcance para <strong>{horizon} días</strong>
          <input
            aria-label="Días de cobertura"
            type="range"
            min={8}
            max={90}
            value={horizon}
            onChange={(e) => setHorizon(Number(e.target.value))}
          />
        </label>
        <label>
          Hasta el{' '}
          <input
            type="date"
            value={plan.target}
            min={addDays(today, 8)}
            max={addDays(today, 90)}
            onChange={(e) => {
              const n = (Date.parse(e.target.value) - Date.parse(today)) / 86400000;
              if (Number.isInteger(n) && n >= 8 && n <= 90) setHorizon(n);
            }}
          />
        </label>
        <p>Próximo pedido para cubrir ese periodo: {displayDay(plan.nextOrder)}</p>
        <p>
          Consumo según las ventas de los últimos 28 días operativos, por día de la semana. El promedio
          incluye los días con turno abierto, incluso si no hubo ventas.
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Artículo</th>
                <th>Saldo útil</th>
                <th>Se acaba el</th>
                <th>Pedir antes del</th>
                <th>Cantidad a pedir</th>
                <th>Última compra por unidad</th>
                <th>Costo estimado</th>
              </tr>
            </thead>
            <tbody>
              {amounts.selected.map((r) => (
                <tr key={r.id}>
                  <th>
                    {r.name}
                    {r.measuredYield && <small>Rendimiento medido</small>}
                  </th>
                  <td>
                    {number.format(r.balance)} {r.unit}
                  </td>
                  <td>{r.until ? displayDay(r.until) : 'Sin consumo medido'}</td>
                  <td>{r.orderBy ? displayDay(r.orderBy) : '—'}</td>
                  <td>
                    <label>
                      <input
                        aria-label={'Cantidad a pedir de ' + r.name}
                        aria-invalid={invalid.has(r.id)}
                        type="number"
                        min={0}
                        step={r.multiple}
                        value={manual[r.id] ?? r.suggested}
                        onChange={(e) => setManual({ ...manual, [r.id]: e.target.value })}
                      />
                      {r.unit}
                    </label>
                    {invalid.has(r.id) && <small role="alert">Usa un múltiplo de {r.multiple} o cero.</small>}
                    {manual[r.id] !== undefined && (
                      <button
                        className="text-button"
                        onClick={() =>
                          setManual((previous) => {
                            const next = { ...previous };
                            delete next[r.id];
                            return next;
                          })
                        }
                      >
                        Usar sugerida ({r.suggested})
                      </button>
                    )}
                  </td>
                  <td>{r.unitCost === null ? 'Sin precio' : money(r.unitCost)}</td>
                  <td>
                    {invalid.has(r.id) || (r.quantity > 0 && r.unitCost === null)
                      ? '—'
                      : money(r.quantity * (r.unitCost ?? 0))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {invalid.size === 0 && (
          <>
            <p>
              Mercancía {money(amounts.goods)} · Comisión {money(amounts.logistics.commission)} · Flete de{' '}
              {amounts.logistics.boxes} cajas {money(amounts.logistics.freight)} · Otros fletes{' '}
              {money(amounts.logistics.otherFreight)}
            </p>
            <strong>
              {amounts.missing.length ? 'Subtotal con precios disponibles' : 'Total estimado'}{' '}
              {money(amounts.total)}
            </strong>
            {amounts.missing.length > 0 && (
              <p className="notice warning">Falta precio de última compra: {amounts.missing.join(', ')}.</p>
            )}
          </>
        )}
      </Panel>
      <Panel title="Historial de pedidos">
        {history.length ? (
          history.flatMap((a) =>
            a.purchaseDownloads!.map((r, i) => <p key={a.id + ':' + i}>{downloadLabel(r)}</p>),
          )
        ) : (
          <p>Todavía no se han descargado pedidos.</p>
        )}
      </Panel>
      {exportRows && (
        <DownloadDialog rows={exportRows} day={today} onClose={() => setExportRows(undefined)} />
      )}
    </>
  );
}
