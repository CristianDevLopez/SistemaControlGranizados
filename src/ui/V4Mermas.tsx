import { useMemo, useState } from 'react';
import { articles } from '../domain/engine.ts';
import { effectiveCounts } from '../domain/effective-counts.ts';
import { addDays, periodStart } from '../domain/business-date.ts';
import { operatingDay, OPERATING_DAY_LABEL, recordBusinessDate } from '../domain/operating-day.ts';
import {
  canReclassifyServedLoss,
  currentMerma,
  inLossPeriod,
  lossOrigin,
  lossTrackingFrom,
  lostSaleValue,
  mermaDate,
} from '../domain/mermas.ts';
import { openLoss, surplusChoices } from '../domain/loss-surplus.ts';
import { pendingReceiptReviews, receiptLineReview } from '../domain/receipt-review.ts';
import type { Request, Shift } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, FieldsForm, Modal, Panel, Stat, date, money, type Field } from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { LiquidFortnightReport } from './LiquidFortnightReport.tsx';
import { LiquidAlerts } from './LiquidAlerts.tsx';
import { PerformanceReport } from './PerformanceReport.tsx';
import { ReceiptReviewCard } from './ReceiptReviewCard.tsx';
import { ReportedLossTime } from './ReportLoss.tsx';

const amountText = (amount: number) => amount.toLocaleString('es-CO', { maximumFractionDigits: 2 });
const lostQuantity = (r: Request) => r.merma!.quantity;
const remainder = (r: Request) =>
  r.merma!.quantity - r.merma!.recoveries.reduce((sum, row) => sum + row.quantity, 0);
const monthLabel = new Intl.DateTimeFormat('es-CO', {
  month: 'long',
  year: 'numeric',
  timeZone: 'America/Bogota',
});
const shortDate = new Intl.DateTimeFormat('es-CO', {
  day: 'numeric',
  month: 'short',
  timeZone: 'America/Bogota',
});
const dayText = (day: string) => shortDate.format(new Date(day + 'T12:00:00Z'));

export function turnLabel(shift?: Shift) {
  if (!shift) return 'Sin turno asociado';
  return [date(shift.openedAt ?? shift.requestedAt), shift.closedAt && date(shift.closedAt)]
    .filter(Boolean)
    .join(' a ');
}

function totals(requests: Request[]) {
  return requests.reduce(
    (sum, request) => {
      const loss = request.merma!;
      const cost = loss.quantity * loss.unitCost;
      const recovered = loss.recoveries.reduce((total, row) => total + row.amount, 0);
      return {
        quantity: sum.quantity + loss.quantity,
        cost: sum.cost + cost,
        sales: sum.sales + lostSaleValue(request),
        recovered: sum.recovered + recovered,
        net: sum.net + cost - recovered,
      };
    },
    { quantity: 0, cost: 0, sales: 0, recovered: 0, net: 0 },
  );
}

function lossStatus(request: Request) {
  switch (request.merma!.state) {
    case 'open':
      return { label: 'Abierta', tone: 'orange' as const };
    case 'partial':
      return { label: 'Conciliada en parte', tone: 'orange' as const };
    case 'lost':
      return { label: 'Cerrada como pérdida', tone: 'neutral' as const };
    case 'reconciled':
      return { label: 'Recuperada', tone: 'green' as const };
  }
}

function costStatus(request: Request) {
  const loss = request.merma!;
  const estimated = Object.values(loss.costBreakdown ?? {}).some((row) => row.source === 'estimated');
  return [loss.costMissing ? 'Sin costo' : '', estimated ? 'Costo estimado' : ''].filter(Boolean).join(' · ');
}

function LossHistory({ request }: { request: Request }) {
  const { state, profiles } = useApp().data!;
  const loss = request.merma!;
  const catalog = new Map(articles(state).map((item) => [item.id, item]));
  const itemName = (article: string) =>
    article === 'cash' ? 'Efectivo' : (catalog.get(article)?.name ?? 'Artículo archivado');
  const quantityWithUnit = (article: string, quantity: number) =>
    article === 'cash'
      ? money(quantity)
      : [amountText(quantity), catalog.get(article)?.unit].filter(Boolean).join(' ');
  const person = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? 'Usuario archivado';
  const shift = state.shifts.find((item) => item.id === loss.shiftId);
  const proposal = shift?.v4Reviews?.find((item) => item.id === loss.sourceId);
  const count =
    proposal?.count ??
    state.counts.find((item) => item.id === loss.sourceId) ??
    state.counts.find((item) => item.id === (shift?.closingReview?.countId ?? shift?.closingCountId));
  const reportRequest = state.requests.find((item) => item.id === loss.reportedLossId);
  const report = reportRequest?.reportedLoss;
  const damage = state.requests.find((item) => item.id === loss.sourceId && item.type === 'damage');
  const receipt = state.receipts.find((item) => item.id === loss.receiptId);
  const receiptReview = receipt && receiptLineReview(state, receipt, loss.article);
  const expected =
    receipt?.expected?.[loss.article] ??
    (loss.article === 'cash' ? count?.expectedCash : count?.expectedItems?.[loss.article]);
  const counted =
    receipt?.items[loss.article] ?? (loss.article === 'cash' ? count?.cash : count?.items[loss.article]);
  const formatQuantity = loss.article === 'cash' ? money : amountText;
  const breakdown = report
    ? Object.fromEntries(
        Object.entries(report.components).map(([article, quantity]) => {
          const linked = state.requests.find(
            (item) =>
              item.merma?.reportedLossId === reportRequest?.id &&
              item.merma?.article === article &&
              !item.merma.superseded,
          );
          return [
            article,
            linked?.merma?.costBreakdown?.[article] ?? {
              quantity,
              unitCost: linked?.merma?.unitCost ?? report.unitCosts[article] ?? 0,
            },
          ];
        }),
      )
    : loss.costBreakdown;
  const cost = breakdown
    ? Object.values(breakdown).reduce((sum, item) => sum + item.quantity * item.unitCost, 0)
    : loss.quantity * loss.unitCost;
  const sales = report
    ? state.requests
        .filter((item) => item.merma?.reportedLossId === reportRequest?.id && !item.merma?.superseded)
        .reduce((sum, item) => sum + lostSaleValue(item), 0)
    : lostSaleValue(request);
  // MR-23: lo que no faltó en un cuadre es un daño y vale solo su costo de mercancía.
  const atCost = loss.article !== 'cash' && loss.type !== 'Cierre' && loss.type !== 'Efectivo';
  return (
    <div className="loss-history-detail">
      <p>
        <strong>{itemName(loss.article)}</strong> · {lossOrigin(loss)} · {date(mermaDate(state, request))}
      </p>
      {shift && (
        <p>
          Turno {turnLabel(shift)} ·{' '}
          <a href={'#review?registro=' + encodeURIComponent(shift.id)}>Ver turno</a>
        </p>
      )}
      {(expected !== undefined || counted !== undefined) && (
        <p>
          {expected !== undefined && <>Esperado {formatQuantity(expected)}. </>}
          {counted !== undefined && <>Contado {formatQuantity(counted)}. </>}
        </p>
      )}
      {proposal?.findings?.[loss.article] !== undefined && (
        <p>Diferencia verificada {formatQuantity(proposal.findings[loss.article])}</p>
      )}
      {receipt && (
        <p>
          Dañados {amountText(receipt.damaged[loss.article] ?? 0)}. {receiptReview?.notes}
        </p>
      )}
      {receiptReview && (
        <p>
          {date(receiptReview.at)} · {person(receiptReview.by)} · Recepción revisada
        </p>
      )}
      {(proposal?.notes || report?.notes || damage?.notes || count?.notes || receipt?.notes) && (
        <p>Nota · {proposal?.notes || report?.notes || damage?.notes || count?.notes || receipt?.notes}</p>
      )}
      {report && (
        <>
          <p>
            {report.description} · {report.reason}
          </p>
          <ReportedLossTime loss={report} />
          {report.evidenceId && <EvidenceButton id={report.evidenceId} />}
        </>
      )}
      {receipt?.photos?.[loss.article]?.map((id) => (
        <EvidenceButton key={id} id={id} />
      ))}
      <h3>Componentes y valoración</h3>
      {atCost ? (
        <>
          <p>Costo de mercancía {money(cost)}</p>
          <p>Es un daño: vale su costo de mercancía y no lleva precio de venta.</p>
        </>
      ) : (
        <>
          <p>
            Costo {money(cost)} · Valor de venta {money(sales)}
          </p>
          <p>
            {loss.saleBasis ??
              report?.saleBasis ??
              (loss.article === 'cash'
                ? 'Importe faltante de efectivo'
                : loss.saleValue
                  ? 'Valor registrado en la operación original'
                  : 'Sin valor de venta registrado')}
          </p>
        </>
      )}
      <ul>
        {breakdown ? (
          Object.entries(breakdown).map(([article, row]) => (
            <li key={article}>
              {itemName(article)} · {quantityWithUnit(article, row.quantity)} ·{' '}
              {money(row.unitCost * row.quantity)}
              {'source' in row && row.source === 'missing' && ' · Sin costo'}
              {'source' in row && row.source === 'estimated' && ' · Costo estimado'}
            </li>
          ))
        ) : (
          <>
            <li>
              {itemName(loss.article)} · {formatQuantity(loss.quantity)}
              {costStatus(request) && ' · ' + costStatus(request)}
            </li>
            {!loss.emptyCup &&
              Object.entries(loss.components ?? {}).map(([article, quantity]) => (
                <li key={article}>
                  {itemName(article)} · {quantityWithUnit(article, quantity)}
                </li>
              ))}
          </>
        )}
      </ul>
      <h3>Registro y conciliaciones</h3>
      {[
        ...loss.history.map((row) => ({ ...row, detail: row.notes })),
        ...loss.recoveries.map((row) => ({
          ...row,
          detail: [
            row.kind === 'money'
              ? 'Dinero recuperado'
              : row.kind === 'product'
                ? 'Producto recuperado'
                : 'Sobrante o apertura vinculado',
            amountText(row.quantity),
            money(row.amount),
            row.notes,
          ].join(' · '),
        })),
      ]
        .sort((a, b) => a.at.localeCompare(b.at))
        .map((row, index) => (
          <p key={index}>
            {date(row.at)} · {person(row.by)} · {row.detail}
          </p>
        ))}
    </div>
  );
}

export function V4Mermas() {
  const app = useApp();
  const { state, actor } = app.data!;
  const today = operatingDay(state.settings[0]);
  const [month, setMonth] = useState(today.slice(0, 7));
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [article, setArticle] = useState('');
  const [historical, setHistorical] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [details, setDetails] = useState<Request>();
  const [drilldown, setDrilldown] = useState<{ title: string; ids: string[] }>();
  const [selected, setSelected] = useState<Request>();
  const [kind, setKind] = useState('product');
  const [surplus, setSurplus] = useState('');
  const [suggestionError, setSuggestionError] = useState('');
  const [discarding, setDiscarding] = useState('');
  const counts = useMemo(() => effectiveCounts(state), [state]);
  const names = new Map(articles(state).map((item) => [item.id, item.name]));
  const itemName = (id: string) => (id === 'cash' ? 'Efectivo' : (names.get(id) ?? 'Artículo archivado'));
  const requestMatches = (r: Request) => month === recordBusinessDate(state, r).slice(0, 7);
  const base = state.requests.filter(
    (r) =>
      r.merma &&
      !r.merma.superseded &&
      (historical
        ? !currentMerma(state, r) && !inLossPeriod(state, mermaDate(state, r))
        : currentMerma(state, r) && requestMatches(r)),
  );
  const entries = base.filter(
    (r) =>
      (!type || lossOrigin(r.merma!) === type) &&
      (!article || article === r.merma!.article) &&
      (!status || (status === 'open' ? openLoss(r) : r.merma!.state === status)),
  );
  const pending = historical
    ? []
    : entries.filter(openLoss).sort((a, b) => mermaDate(state, b).localeCompare(mermaDate(state, a)));
  const history = new Map<string, Request[]>();
  for (const request of entries
    .filter((r) => historical || !openLoss(r))
    .sort((a, b) => mermaDate(state, b).localeCompare(mermaDate(state, a)))) {
    const week = periodStart(recordBusinessDate(state, request), 'week');
    history.set(week, [...(history.get(week) ?? []), request]);
  }
  const receipts = historical
    ? []
    : pendingReceiptReviews(state).filter(
        (receipt) =>
          receipt.by !== actor.id &&
          month === recordBusinessDate(state, receipt).slice(0, 7) &&
          (!status || status === 'open') &&
          (!type || type === 'Daño o faltante de transporte') &&
          (!article || Object.hasOwn(receipt.items, article)),
      );
  const suggestions = pending.flatMap((request) =>
    surplusChoices(state, request, counts).map((option) => ({ request, ...option })),
  );
  const summary = totals(entries);
  const liveSelected = state.requests.find((r) => r.id === selected?.id);
  const liveDetails = state.requests.find((r) => r.id === details?.id);
  const loss = liveSelected?.merma;
  const choices = liveSelected ? surplusChoices(state, liveSelected, counts) : [];
  const selectedChoice = choices.find((option) => option.count.id === surplus);
  const start = (request: Request, action?: string, countId = '') => {
    setSelected(request);
    setSurplus(countId);
    setKind(action ?? (request.merma?.article === 'cash' ? 'money' : 'product'));
  };
  const discard = async (request: Request, countId: string) => {
    setSuggestionError('');
    setDiscarding(request.id + countId);
    try {
      await app.run('v4', {
        action: 'reconcile',
        mermaId: request.id,
        kind: 'discard_surplus',
        surplusCountId: countId,
      });
      app.toast('Sobrante descartado.');
    } catch (error) {
      setSuggestionError((error as Error).message);
    } finally {
      setDiscarding('');
    }
  };
  const fields: Field[] = [];
  if (loss && liveSelected && (kind === 'product' || (kind === 'money' && loss.article !== 'cash'))) {
    fields.push({
      name: 'quantity',
      label: 'Cantidad que se recupera',
      type: 'number',
      min: 0.001,
      step: '0.001',
      value: Math.min(remainder(liveSelected), selectedChoice?.remaining ?? Infinity),
      required: true,
    });
  }
  if (kind === 'money') {
    fields.push(
      { name: 'amount', label: 'Dinero recibido', type: 'money', required: true },
      {
        name: 'destination',
        label: 'Dónde entró el dinero',
        type: 'select',
        required: true,
        options: [
          ...(state.shifts.some((s) => s.status === 'open')
            ? [{ value: 'cash', label: 'Caja del turno abierto' }]
            : []),
          ...state.locations.filter((row) => row.active).map((row) => ({ value: row.id, label: row.name })),
        ],
      },
    );
  }
  if (kind === 'money' || (kind === 'product' && !surplus)) {
    fields.push({
      name: 'from',
      label: kind === 'product' ? 'De dónde volvió' : 'Quién pagó',
      type: 'select',
      required: true,
      options: (kind === 'product'
        ? ['Se encontró en el local', 'Lo repuso el transportador', 'Lo repuso el proveedor']
        : ['Cliente', 'Transportador', 'Proveedor', 'Otro']
      ).map((value) => ({ value, label: value })),
    });
  }
  fields.push({ name: 'notes', label: 'Nota', type: 'textarea', maxLength: 1500, required: true });
  const openDetail = (request: Request) => setDetails(request);
  const actionOptions = (request: Request) => {
    const m = request.merma!;
    return [
      ...(openLoss(request)
        ? [
            ...(m.article !== 'cash' ? [['product', 'Recuperar producto']] : []),
            ['money', 'Recuperar dinero'],
            ['loss', 'Cerrar como pérdida'],
          ]
        : []),
      ...(m.state === 'lost' ? [['reopen', 'Reabrir']] : []),
      ...(!m.emptyCup && m.article.startsWith('cup:') && Object.keys(m.components ?? {}).length > 0
        ? [['empty', 'Vaso vacío perdido o dañado · cerrar como pérdida']]
        : []),
      ...(canReclassifyServedLoss(m) ? [['served', 'Corregir a vaso servido con licor']] : []),
    ];
  };
  const row = (request: Request, actions = true) => {
    const m = request.merma!;
    const status = lossStatus(request);
    const shift = state.shifts.find((item) => item.id === m.shiftId);
    const showActions = actions && !historical && actor.role === 'admin';
    return (
      <article className="loss-row" key={request.id}>
        <div className="loss-row-main">
          <button type="button" className="text-button" onClick={() => openDetail(request)}>
            {m.article === 'cash'
              ? 'Faltante ' + money(m.quantity)
              : itemName(m.article) + ' · ' + amountText(m.quantity)}
          </button>
          <small>
            {lossOrigin(m)} · {date(mermaDate(state, request))}
            {shift && ' · Turno ' + turnLabel(shift)}
          </small>
        </div>
        <div className="loss-row-amount">
          <strong>{money(m.quantity * m.unitCost)}</strong>
          <small>{costStatus(request)}</small>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        {actions && (
          <div className="loss-row-actions">
            {(openLoss(request) || historical) && (
              <button
                type="button"
                className="button secondary small"
                disabled={!showActions}
                onClick={() => start(request)}
              >
                Conciliar
              </button>
            )}
            {!openLoss(request) && m.state === 'lost' && showActions && (
              <button
                type="button"
                className="button secondary small"
                onClick={() => start(request, 'reopen')}
              >
                Reabrir
              </button>
            )}
            <details className="loss-row-menu">
              <summary aria-label={'Más acciones para ' + itemName(m.article)}>⋯</summary>
              <div className="loss-menu-content">
                <button
                  type="button"
                  className="text-button"
                  onClick={(event) => {
                    const menu = event.currentTarget.closest('details');
                    menu?.removeAttribute('open');
                    menu?.querySelector('summary')?.focus();
                    openDetail(request);
                  }}
                >
                  Historia completa
                </button>
                {showActions &&
                  actionOptions(request)
                    .filter(([value]) => !['product', 'reopen'].includes(value))
                    .map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className="text-button"
                        onClick={(event) => {
                          const menu = event.currentTarget.closest('details');
                          menu?.removeAttribute('open');
                          menu?.querySelector('summary')?.focus();
                          start(request, value);
                        }}
                      >
                        {label}
                      </button>
                    ))}
              </div>
            </details>
          </div>
        )}
      </article>
    );
  };
  const renderSummary = (
    title: string,
    keyFor: (request: Request) => string,
    labelFor: (id: string) => string,
  ) => {
    const groups = new Map<string, Request[]>();
    for (const request of entries) {
      const key = keyFor(request);
      groups.set(key, [...(groups.get(key) ?? []), request]);
    }
    return (
      <Panel title={title}>
        {groups.size ? (
          <div className="table-wrap">
            <table className="loss-summary">
              <thead>
                <tr>
                  <th scope="col">{title === 'Por tipo' ? 'Tipo' : 'Artículo'}</th>
                  <th scope="col">Cantidad</th>
                  <th scope="col">Costo</th>
                  <th scope="col">Ventas perdidas</th>
                  <th scope="col">Recuperado</th>
                  <th scope="col">Neto</th>
                </tr>
              </thead>
              <tbody>
                {[...groups.entries()].map(([id, values]) => {
                  const total = totals(values);
                  return (
                    <tr key={id}>
                      <th scope="row">
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => setDrilldown({ title: labelFor(id), ids: values.map((r) => r.id) })}
                        >
                          {labelFor(id)}
                        </button>
                      </th>
                      <td>
                        {id === 'cash' || id === 'Faltante de efectivo'
                          ? money(total.quantity)
                          : amountText(total.quantity)}
                      </td>
                      <td>{money(total.cost)}</td>
                      <td>{money(total.sales)}</td>
                      <td>{money(total.recovered)}</td>
                      <td>{money(total.net)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Sin pérdidas en este filtro" />
        )}
      </Panel>
    );
  };
  const from = lossTrackingFrom(state);
  return (
    <div className="page-stack">
      <div className="button-row">
        <button type="button" className="button secondary" onClick={() => setFilterOpen(true)}>
          Filtrar
        </button>
        <span>
          {month && !historical ? monthLabel.format(new Date(month + '-01T12:00:00Z')) : 'Historial'} ·{' '}
          {type || 'Todos los tipos'}
        </span>
        {from && (
          <button type="button" className="text-button" onClick={() => setHistorical(!historical)}>
            {historical ? 'Volver al conteo vigente' : 'Ver historial anterior al reinicio'}
          </button>
        )}
      </div>
      {historical && <h2>Historial anterior al reinicio · solo consulta</h2>}
      {!historical && (
        <Panel title="Por resolver">
          {suggestionError && (
            <p className="form-error" role="alert">
              {suggestionError}
            </p>
          )}
          {!pending.length && !receipts.length && !suggestions.length ? <Empty title="Todo al día" /> : null}
          {pending.map((request) => row(request))}
          {receipts.map((receipt) => (
            <ReceiptReviewCard key={receipt.id} receipt={receipt} />
          ))}
          {suggestions.map(({ request, count, remaining, adjustment }) => (
            <div className="notice info" key={request.id + count.id}>
              <p>
                <strong>
                  Sobrante de {amountText(remaining)} · {itemName(request.merma!.article)}
                </strong>
              </p>
              <p>
                Pérdida del turno {turnLabel(state.shifts.find((item) => item.id === request.merma?.shiftId))}{' '}
                · Sobrante del turno {turnLabel(state.shifts.find((item) => item.id === count.shiftId))} (
                {date(count.cutoffAt ?? count.at)}). Vincular recupera la merma con el sobrante ya contado. El
                inventario conserva su saldo.
              </p>
              {adjustment && (
                <p>
                  Posible origen · corrección de {amountText(adjustment.quantity)} el {date(adjustment.at)}.{' '}
                  {state.audit.find((item) => item.eventId === adjustment.eventId)?.detail}
                </p>
              )}
              <div className="button-row">
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => start(request, 'product', count.id)}
                >
                  Vincular a la pérdida
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={!!discarding}
                  onClick={() => void discard(request, count.id)}
                >
                  {discarding === request.id + count.id ? 'Descartando…' : 'No es la misma'}
                </button>
                {adjustment && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => start(request, 'undo_correction', count.id)}
                  >
                    Deshacer corrección
                  </button>
                )}
              </div>
            </div>
          ))}
        </Panel>
      )}
      <Panel title="Historial">
        {history.size ? (
          [...history.entries()].map(([week, requests]) => (
            <details className="loss-group" key={week} open={historical || undefined}>
              <summary>
                Semana del {dayText(week)} al {dayText(addDays(week, 6))} · {requests.length}
              </summary>
              {requests.map((request) => row(request))}
            </details>
          ))
        ) : (
          <Empty title="Sin pérdidas en el historial" />
        )}
      </Panel>
      <div className="stats-grid">
        <Stat label="Pérdidas al costo" value={money(summary.cost)} />
        <Stat label="Ventas perdidas" value={money(summary.sales)} />
        <Stat label="Recuperado" value={money(summary.recovered)} />
        <Stat label="Pérdida neta" value={money(summary.net)} />
      </div>
      {renderSummary(
        'Por tipo',
        (r) => lossOrigin(r.merma!),
        (value) => value,
      )}
      {renderSummary('Por artículo', (r) => r.merma!.article, itemName)}
      {!historical && (
        <div className="button-row">
          <a href="#inventory?seccion=loss&informe=correcciones">Correcciones de bolsas y paquetes</a>
          <a href="#inventory?seccion=loss&informe=reportadas">Pérdidas reportadas por artículo y motivo</a>
          <a href="#inventory?seccion=loss&informe=diferencias">Lo que no cuadra</a>
        </div>
      )}
      {filterOpen && (
        <Modal title="Filtrar pérdidas" onClose={() => setFilterOpen(false)}>
          <p>{OPERATING_DAY_LABEL}</p>
          <FieldsForm
            fields={[
              { name: 'month', type: 'month', label: 'Mes operativo', value: month, required: true },
              {
                name: 'type',
                type: 'select',
                label: 'Tipo',
                value: type || 'all',
                options: [
                  { value: 'all', label: 'Todos los tipos' },
                  ...[
                    'Faltante de conteo',
                    'Daño reportado',
                    'Daño o faltante de transporte',
                    'Faltante de efectivo',
                    'Diferencia de dulces',
                  ].map((value) => ({ value, label: value })),
                ],
              },
              {
                name: 'status',
                type: 'select',
                label: 'Estado',
                value: status || 'all',
                options: [
                  { value: 'all', label: 'Todos los estados' },
                  { value: 'open', label: 'Por resolver' },
                  { value: 'lost', label: 'Cerradas como pérdida' },
                  { value: 'reconciled', label: 'Recuperadas' },
                ],
              },
              {
                name: 'article',
                type: 'select',
                label: 'Artículo',
                value: article || 'all',
                options: [
                  { value: 'all', label: 'Todos los artículos' },
                  { value: 'cash', label: 'Efectivo' },
                  ...[...names].map(([value, label]) => ({ value, label })),
                ],
              },
            ]}
            submit="Aplicar filtros"
            onCancel={() => setFilterOpen(false)}
            onSubmit={async (values) => {
              setMonth(values.month);
              setType(values.type === 'all' ? '' : values.type);
              setStatus(values.status === 'all' ? '' : values.status);
              setArticle(values.article === 'all' ? '' : values.article);
              setHistorical(false);
              setFilterOpen(false);
            }}
          />
        </Modal>
      )}
      {drilldown && (
        <Modal title={drilldown.title} onClose={() => setDrilldown(undefined)}>
          {entries.filter((r) => drilldown.ids.includes(r.id)).map((r) => row(r, false))}
        </Modal>
      )}
      {liveDetails && (
        <Modal title="Historia completa" onClose={() => setDetails(undefined)}>
          <LossHistory request={liveDetails} />
        </Modal>
      )}
      {liveSelected && loss && (
        <Modal title="Conciliar pérdida" onClose={() => setSelected(undefined)}>
          {kind !== 'undo_correction' && (
            <label className="field">
              Acción
              <select
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value);
                  setSurplus('');
                }}
              >
                {actionOptions(liveSelected).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {kind === 'product' && choices.length > 0 && (
            <label className="field">
              Vincular sobrante ya contado (opcional)
              <select value={surplus} onChange={(event) => setSurplus(event.target.value)}>
                <option value="">Sin vincular</option>
                {choices.map(({ count, remaining }) => (
                  <option key={count.id} value={count.id}>
                    {date(count.at)} · {amountText(remaining)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <p>
            {kind === 'product' &&
              (surplus
                ? 'La recuperación queda vinculada al conteo. Conserva el saldo de inventario.'
                : 'Registra el producto que volvió al local.')}
            {kind === 'empty' &&
              'Devuelve el líquido y los dulces descontados. Conserva el costo del envase y cierra la pérdida.'}
            {kind === 'served' &&
              'Actualiza la valoración al precio con licor. Descuenta los componentes pendientes de conteo.'}
            {kind === 'undo_correction' &&
              'Revierte la corrección con un movimiento registrado y conserva los ajustes ya reflejados en el conteo.'}
          </p>
          <FieldsForm
            key={kind + surplus}
            fields={fields}
            submit={kind === 'undo_correction' ? 'Confirmar corrección' : 'Guardar conciliación'}
            onSubmit={async (values) => {
              await app.run('v4', {
                action: 'reconcile',
                mermaId: liveSelected.id,
                kind,
                ...values,
                ...(surplus && { surplusCountId: surplus }),
                ...(kind === 'undo_correction' && { adjustmentId: selectedChoice?.adjustment?.id }),
              });
              setSelected(undefined);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

export function InventoryLossReports() {
  const { state } = useApp().data!;
  const names = new Map(articles(state).map((item) => [item.id, item.name]));
  const grouped = new Map<string, { title: string; requests: Request[] }>();
  const add = (article: string, loss: NonNullable<Request['reportedLoss']>, request: Request) => {
    const title = (names.get(article) ?? 'Artículo archivado') + ' · ' + (loss.reasonType ?? loss.reason);
    const group = grouped.get(title) ?? { title, requests: [] };
    group.requests.push(request);
    grouped.set(title, group);
  };
  for (const request of state.requests) {
    if (request.reportedLoss && request.status === 'pending')
      for (const article of Object.keys(request.reportedLoss.components))
        add(article, request.reportedLoss, request);
    if (request.merma?.reportedLossId && currentMerma(state, request)) {
      const source = state.requests.find((item) => item.id === request.merma!.reportedLossId)?.reportedLoss;
      if (source) add(request.merma.article, source, request);
    }
  }
  const corrections = state.stock
    .filter(
      (movement) =>
        ['open_bag_void', 'open_candy_void', 'open_package_void'].includes(movement.reason) ||
        (['open_bag', 'open_candy'].includes(movement.reason) &&
          state.bags.some((bag) => bag.source === 'count' && bag.openedAt === movement.at)),
    )
    .filter((row) => /^(sealed_bag|candy_pack|package):/.test(row.article));
  return (
    <div className="page-stack">
      <LiquidAlerts />
      <PerformanceReport />
      <div id="correcciones" tabIndex={-1}>
        <Panel title="Correcciones de bolsas y paquetes">
          {corrections.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Fecha</th>
                    <th scope="col">Artículo</th>
                    <th scope="col">Cantidad</th>
                  </tr>
                </thead>
                <tbody>
                  {corrections.map((row) => (
                    <tr key={row.id}>
                      <td>{date(row.at)}</td>
                      <td>{names.get(row.article)}</td>
                      <td>{amountText(row.quantity)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="Sin correcciones registradas" />
          )}
        </Panel>
      </div>
      <div id="reportadas" tabIndex={-1}>
        <Panel title="Pérdidas reportadas por artículo y motivo">
          {grouped.size ? (
            [...grouped.values()].map((group) => (
              <details className="loss-group" key={group.title}>
                <summary>
                  <strong>{group.title}</strong> · {group.requests.length}
                </summary>
                {group.requests.map((request) =>
                  request.merma ? (
                    <details key={request.id} className="loss-group">
                      <summary>Historia completa</summary>
                      <LossHistory request={request} />
                    </details>
                  ) : (
                    <p key={request.id}>
                      <Badge tone="orange">Pendiente de revisión</Badge> {request.reportedLoss!.description}
                    </p>
                  ),
                )}
              </details>
            ))
          ) : (
            <Empty title="Sin pérdidas reportadas" />
          )}
        </Panel>
      </div>
      <div id="diferencias" tabIndex={-1}>
        <Panel title="Lo que no cuadra">
          <LiquidFortnightReport state={state} />
          {state.requests
            .filter((r) => r.merma?.type === 'Dulces' && currentMerma(state, r))
            .map((r) => (
              <p key={r.id}>
                {names.get(r.merma!.article)} · {amountText(lostQuantity(r))} · {date(r.at)}
              </p>
            ))}
        </Panel>
      </div>
    </div>
  );
}
