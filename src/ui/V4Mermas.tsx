import { operatingDay, recordBusinessDate, OPERATING_DAY_LABEL } from '../domain/operating-day.ts';
import { PerformanceReport } from './PerformanceReport.tsx';
import { useState } from 'react';
import { articles } from '../domain/engine.ts';
import { receiptLineReview } from '../domain/receipt-review.ts';
import { businessDay, periodStart } from '../domain/business-date.ts';
import {
  canReclassifyServedLoss,
  currentMerma,
  inLossPeriod,
  lossTrackingFrom,
  lostSaleValue,
} from '../domain/mermas.ts';
import type { Request } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, FieldsForm, Modal, Panel, Stat, date, money, type Field } from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { LiquidFortnightReport } from './LiquidFortnightReport.tsx';
import { LiquidAlerts } from './LiquidAlerts.tsx';
import { ReportedLossTime } from './ReportLoss.tsx';

export function V4Mermas() {
  const app = useApp(),
    { state, actor, profiles } = app.data!;
  const [type, setType] = useState('Todas'),
    [status, setStatus] = useState('all'),
    [period, setPeriod] = useState('month'),
    [article, setArticle] = useState('');
  const [historical, setHistorical] = useState(false);
  const [dateFrom, setDateFrom] = useState(''),
    [dateTo, setDateTo] = useState('');
  const inSelectedDays = (r: Request) => {
    const day = recordBusinessDate(state, r);
    return dateFrom || dateTo
      ? (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo)
      : historical || day >= cutoff;
  };
  const from = lossTrackingFrom(state);
  const [selected, setSelected] = useState<Request>(),
    [kind, setKind] = useState('product');
  const [receipt, setReceipt] = useState<{ id: string; article: string }>();
  const [surplus, setSurplus] = useState('');
  const names = new Map(articles(state).map((a) => [a.id, a.name]));
  const availableSurplus = (countId: string, articleId: string, amount: number) =>
    amount -
    state.requests
      .filter((r) => r.merma?.article === articleId && !r.merma.superseded)
      .flatMap((r) => r.merma!.recoveries)
      .filter((r) => r.from === countId)
      .reduce((n, r) => n + r.quantity, 0);
  const hints = state.counts
    .filter((c) => inLossPeriod(state, c.cutoffAt ?? c.at))
    .flatMap((c) =>
      Object.entries(c.differences ?? {}).flatMap(([articleId, amount]) => {
        const remaining = availableSurplus(c.id, articleId, amount);
        const recent = state.requests
          .filter(
            (r) =>
              r.merma?.article === articleId &&
              currentMerma(state, r) &&
              ['open', 'partial'].includes(r.merma.state) &&
              r.at <= c.at,
          )
          .sort((a, b) => b.at.localeCompare(a.at))[0];
        return remaining > 0 && recent ? [{ countId: c.id, articleId, remaining, recent }] : [];
      }),
    );
  const cutoff = periodStart(operatingDay(state.settings[0]), period);
  const entries = state.requests.filter(
    (r) =>
      r.merma &&
      !r.merma.superseded &&
      (historical ? !currentMerma(state, r) : currentMerma(state, r)) &&
      inSelectedDays(r) &&
      (type === 'Todas' || r.merma.type === type) &&
      (!article || r.merma.article === article) &&
      (status === 'all' ||
        (status === 'open' ? ['open', 'partial'].includes(r.merma.state) : r.merma.state === status)),
  );
  const total = entries.reduce((n, r) => n + r.merma!.quantity * r.merma!.unitCost, 0);
  const lostSales = entries.reduce((sum, loss) => sum + lostSaleValue(loss), 0);
  const lossByRequest = new Map(
    state.requests.filter((r) => r.reportedLoss).map((r) => [r.id, r.reportedLoss!]),
  );
  const groupedReports = new Map<string, { article: string; reason: string; entries: Request[] }>();
  const addToReportGroup = (article: string, lossId: string, entry: Request) => {
    const loss = lossByRequest.get(lossId);
    if (!loss) return;
    const reason = loss.reasonType ?? loss.reason;
    const key = JSON.stringify([article, reason]);
    const group = groupedReports.get(key) ?? { article, reason, entries: [] };
    group.entries.push(entry);
    groupedReports.set(key, group);
  };
  for (const entry of entries) {
    const { article, reportedLossId } = entry.merma!;
    if (reportedLossId) addToReportGroup(article, reportedLossId, entry);
  }
  if (!historical && status === 'all' && (type === 'Todas' || type === 'Reportadas')) {
    for (const request of state.requests) {
      if (request.status !== 'pending' || !request.reportedLoss || !inSelectedDays(request)) continue;
      for (const component in request.reportedLoss.components)
        if (!article || article === component) addToReportGroup(component, request.id, request);
    }
  }
  const recovered = entries.reduce(
    (n, r) => n + r.merma!.recoveries.reduce((sum, x) => sum + x.amount, 0),
    0,
  );
  const open = entries.filter((r) => ['open', 'partial'].includes(r.merma!.state)).length;
  const m = selected?.merma;
  const fields: Field[] = [
    ...(kind === 'product' || kind === 'money'
      ? [
          {
            name: 'quantity',
            label: 'Cantidad que se recupera',
            type: 'number' as const,
            min: 0.001,
            step: '0.001',
            value: m ? m.quantity - m.recoveries.reduce((n, r) => n + r.quantity, 0) : 1,
            required: true,
          },
        ]
      : []),
    ...(kind === 'money'
      ? [
          { name: 'amount', label: 'Dinero recibido', type: 'money' as const, required: true },
          {
            name: 'destination',
            label: 'Dónde entró el dinero',
            type: 'select' as const,
            required: true,
            options: [
              ...(state.shifts.some((s) => s.status === 'open')
                ? [{ value: 'cash', label: 'Caja del turno abierto' }]
                : []),
              ...state.locations.filter((l) => l.active).map((l) => ({ value: l.id, label: l.name })),
            ],
          },
        ]
      : []),
    ...(kind === 'product' || kind === 'money'
      ? [
          {
            name: 'from',
            label: kind === 'product' ? 'De dónde volvió' : 'Quién pagó',
            type: 'select' as const,
            required: true,
            options: (kind === 'product'
              ? ['Se encontró en el local', 'Lo repuso el transportador', 'Lo repuso el proveedor']
              : ['Cliente', 'Transportador', 'Proveedor', 'Otro']
            ).map((value) => ({ value, label: value })),
          },
        ]
      : []),
    ...(kind === 'product' && m
      ? [
          {
            name: 'surplusCountId',
            label: 'Vincular sobrante ya contado (opcional)',
            type: 'select' as const,
            value: surplus,
            options: state.counts
              .filter(
                (c) =>
                  inLossPeriod(state, c.cutoffAt ?? c.at) &&
                  availableSurplus(c.id, m.article, c.differences?.[m.article] ?? 0) > 0,
              )
              .map((c) => ({
                value: c.id,
                label: date(c.at) + ' · ' + availableSurplus(c.id, m.article, c.differences![m.article]),
              })),
          },
        ]
      : []),
    { name: 'notes', label: 'Nota', type: 'textarea', required: true },
  ];
  const renderEntry = (r: Request) => {
    const merma = r.merma!;
    return (
      <Panel key={r.id}>
        <Badge
          tone={
            merma.state === 'open'
              ? 'red'
              : merma.state === 'partial'
                ? 'orange'
                : merma.state === 'reconciled'
                  ? 'green'
                  : 'neutral'
          }
        >
          {
            {
              open: 'Abierta',
              partial: 'Conciliada en parte',
              reconciled: 'Conciliada',
              lost: 'Cerrada como pérdida',
            }[merma.state]
          }
        </Badge>
        <h3>
          {merma.reason ??
            (merma.article === 'cash' ? 'Efectivo' : (names.get(merma.article) ?? merma.article))}{' '}
          · {merma.quantity}
        </h3>
        <p>
          <strong>Valor de venta {money(lostSaleValue(r))}</strong> · Costo{' '}
          {money(merma.unitCost * merma.quantity)} · {merma.type}
        </p>
        <p>
          {date(r.at)} ·{' '}
          {merma.shiftId ? 'Turno ' + merma.shiftId.slice(0, 8) : 'Registro ' + merma.sourceId.slice(0, 8)}
        </p>
        <button
          className="button secondary"
          disabled={historical}
          onClick={() => {
            setSelected(r);
            setSurplus('');
            setKind(merma.state === 'lost' ? 'reopen' : merma.article === 'cash' ? 'money' : 'product');
          }}
        >
          Conciliar
        </button>
        <details>
          <summary>Historia completa</summary>
          {merma.reportedLossId &&
            (() => {
              const loss = lossByRequest.get(merma.reportedLossId);
              return loss ? (
                <>
                  <p>
                    {loss.reason} · {loss.notes}
                  </p>
                  <ReportedLossTime loss={loss} />
                  {loss.evidenceId && <EvidenceButton id={loss.evidenceId} />}
                </>
              ) : null;
            })()}
          {merma.history.map((h, i) => (
            <p key={i}>
              {date(h.at)} · {h.notes}
            </p>
          ))}
          {merma.recoveries.map((h) => (
            <p key={h.id}>
              {date(h.at)} · {h.kind === 'money' ? 'Dinero' : 'Producto'} · {h.quantity} · {money(h.amount)} ·{' '}
              {h.notes}
            </p>
          ))}
        </details>
      </Panel>
    );
  };
  return (
    <div className="page-stack">
      <p>{OPERATING_DAY_LABEL}</p>
      <div className="form-grid">
        <label>
          Desde
          <input
            aria-label="Desde (día operativo)"
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
          />
        </label>
        <label>
          Hasta
          <input
            aria-label="Hasta (día operativo)"
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
          />
        </label>
      </div>
      <LiquidAlerts />
      <PerformanceReport />
      <Panel title="Correcciones de bolsas y paquetes">
        <p>Estas correcciones no cuentan como pérdidas.</p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Corrección</th>
                <th>Artículo</th>
                <th>Cantidad</th>
              </tr>
            </thead>
            <tbody>
              {state.stock
                .filter(
                  (m) =>
                    ((m.reason === 'open_bag' || m.reason === 'open_candy') &&
                      state.bags.some((b) => b.source === 'count' && b.openedAt === m.at)) ||
                    ['open_bag_void', 'open_candy_void', 'open_package_void'].includes(m.reason),
                )
                .filter(
                  (m) =>
                    m.article.startsWith('sealed_bag:') ||
                    m.article.startsWith('candy_pack:') ||
                    m.article.startsWith('package:'),
                )
                .map((m) => (
                  <tr key={m.id}>
                    <td>{date(m.at)}</td>
                    <td>
                      {m.article.startsWith('candy_pack:')
                        ? 'Corrección de paquetes'
                        : 'Corrección de bolsas'}
                    </td>
                    <td>{articles(state).find((a) => a.id === m.article)?.name}</td>
                    <td>{m.quantity}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Panel>
      {from && (
        <div className="notice info">
          <p>
            El registro de pérdidas empieza el {from.split('-').reverse().join('/')} (hora de Colombia). El
            historial anterior se conserva por separado.
          </p>
          <button className="button secondary" onClick={() => setHistorical(!historical)}>
            {historical ? 'Volver al conteo vigente' : 'Ver historial anterior al reinicio'}
          </button>
        </div>
      )}
      {historical && <h2>Historial anterior al reinicio · solo consulta</h2>}
      <div className="stats-grid">
        <Stat label="Pérdidas al costo" value={money(total)} />
        <Stat label="Ventas perdidas (precio de venta)" value={money(lostSales)} />
        <Stat label="Recuperado" value={money(recovered)} />
        <Stat label="Pérdida neta" value={money(total - recovered)} />
        <Stat label="Abiertas" value={String(open)} />
      </div>
      {entries.some((r) => r.merma!.costMissing) && (
        <p className="notice warning">
          Hay pérdidas con costos históricos pendientes. Los importes incluyen solo los componentes con costo
          registrado.
        </p>
      )}
      {!historical &&
        hints.map((hint) => (
          <div className="notice info" key={hint.countId + hint.articleId}>
            Sobrante de {hint.remaining} · {names.get(hint.articleId) ?? hint.articleId}. Hay una merma
            anterior abierta.
            <button
              className="button secondary"
              onClick={() => {
                setSelected(hint.recent);
                setKind('product');
                setSurplus(hint.countId);
              }}
            >
              Vincular a la pérdida
            </button>
          </div>
        ))}
      <div className="tabs">
        {['Todas', 'Cierre', 'Efectivo', 'Transporte', 'Daños', 'Dulces', 'Reportadas'].map((value) => (
          <button key={value} className={type === value ? 'active' : ''} onClick={() => setType(value)}>
            {value}
          </button>
        ))}
      </div>
      <div className="tabs">
        {[
          ['all', 'Todos los estados'],
          ['open', 'Abiertas'],
          ['reconciled', 'Conciliadas'],
          ['lost', 'Cerradas como pérdida'],
        ].map(([value, label]) => (
          <button key={value} className={status === value ? 'active' : ''} onClick={() => setStatus(value)}>
            {label}
          </button>
        ))}
      </div>
      <div className="table-toolbar">
        <select
          aria-label="Período de pérdidas y recuperaciones"
          disabled={historical}
          value={period}
          onChange={(e) => {
            setPeriod(e.target.value);
            setDateFrom('');
            setDateTo('');
          }}
        >
          {[
            ['day', 'Día'],
            ['week', 'Semana'],
            ['fortnight', 'Quincena'],
            ['month', 'Mes'],
          ].map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select aria-label="Artículo de merma" value={article} onChange={(e) => setArticle(e.target.value)}>
          <option value="">Todos los artículos</option>
          <option value="cash">Efectivo</option>
          {articles(state).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>
      {entries.length || groupedReports.size ? (
        <>
          {entries.filter((r) => !lossByRequest.has(r.merma!.reportedLossId ?? '')).map(renderEntry)}
          {groupedReports.size > 0 && (
            <Panel title="Pérdidas reportadas por artículo y motivo">
              {[...groupedReports].map(([key, group]) => (
                <details className="loss-group" key={key}>
                  <summary>
                    <strong>
                      {names.get(group.article) ?? group.article} · {group.reason}
                    </strong>
                    {' · '}
                    {group.entries.length} {group.entries.length === 1 ? 'reporte' : 'reportes'}
                  </summary>
                  {group.entries.map((entry) =>
                    entry.merma ? (
                      renderEntry(entry)
                    ) : (
                      <Panel key={entry.id}>
                        <Badge tone="orange">Pendiente de revisión</Badge>
                        <p>
                          {entry.reportedLoss!.description} · {entry.reportedLoss!.notes}
                        </p>
                        <ReportedLossTime loss={entry.reportedLoss!} />
                      </Panel>
                    ),
                  )}
                </details>
              ))}
            </Panel>
          )}
        </>
      ) : (
        <Empty title="Sin pérdidas en este filtro" />
      )}
      {!historical && (type === 'Todas' || type === 'Transporte') && (
        <Panel title="Recepciones por revisar">
          {state.receipts
            .filter((r) => r.v4 && inLossPeriod(state, r.at))
            .flatMap((r) =>
              Object.keys(r.items)
                .filter((article) => !receiptLineReview(state, r, article))
                .map((article) => (
                  <div className="list-row" key={r.id + article}>
                    <div>
                      <strong>{names.get(article) ?? article}</strong>
                      <small>
                        {date(r.at)} · Dañados {r.damaged[article] ?? 0} · Faltantes{' '}
                        {r.missing?.[article] === 'lost'
                          ? Math.max(0, (r.expected?.[article] ?? 0) - r.items[article])
                          : 0}
                      </small>
                      <div className="button-row">
                        {r.photos?.[article]?.map((id) => (
                          <EvidenceButton key={id} id={id} />
                        ))}
                      </div>
                    </div>
                    <button
                      className="button secondary"
                      disabled={r.by === actor.id}
                      onClick={() => setReceipt({ id: r.id, article })}
                    >
                      {r.by === actor.id ? 'Requiere otro admin' : 'Aceptar o corregir'}
                    </button>
                  </div>
                )),
            )}
        </Panel>
      )}
      {!historical && (
        <Panel title="Lo que no cuadra">
          <LiquidFortnightReport state={state} />
          {state.requests
            .filter((r) => r.merma?.type === 'Dulces' && currentMerma(state, r))
            .map((r) => (
              <p key={r.id}>
                {names.get(r.merma!.article)} · {r.merma!.quantity} · {date(r.at)}
              </p>
            ))}
        </Panel>
      )}
      {selected && (
        <Modal title="Conciliar pérdida" onClose={() => setSelected(undefined)}>
          <label className="field">
            Acción
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {[
                ['product', 'Recuperar producto'],
                ['money', 'Recuperar dinero'],
                ['loss', 'Cerrar como pérdida'],
                ['reopen', 'Reabrir'],
                ...(!m?.emptyCup && m?.article.startsWith('cup:')
                  ? [['empty', 'Vaso vacío perdido o dañado']]
                  : []),
                ...(m && canReclassifyServedLoss(m) ? [['served', 'Corregir a vaso servido con licor']] : []),
              ].map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p>
            {kind === 'product'
              ? 'Úsalo cuando lo que faltó volvió al local. Vincula el sobrante si ya se contó.'
              : kind === 'money'
                ? 'Úsalo cuando alguien pagó lo faltante. El ingreso quedará en la cuenta elegida.'
                : kind === 'loss'
                  ? 'Úsalo cuando ya no se va a recuperar. Puedes reabrirlo después.'
                  : kind === 'empty'
                    ? 'Solo se perdió el envase. Se devuelven el líquido y los dulces atribuidos al vaso servido.'
                    : 'La merma volverá a estar disponible para conciliaciones.'}
          </p>
          <FieldsForm
            key={kind}
            fields={fields}
            onSubmit={async (values) => {
              await app.run('v4', { action: 'reconcile', mermaId: selected.id, kind, ...values });
              setSelected(undefined);
            }}
          />
        </Modal>
      )}
      {receipt && (
        <Modal title="Revisar mercancía" onClose={() => setReceipt(undefined)}>
          <FieldsForm
            fields={[
              {
                name: 'good',
                label: 'Dañados que en realidad llegaron bien (0 acepta la merma)',
                type: 'number',
                value: 0,
                min: 0,
                max: state.receipts.find((r) => r.id === receipt.id)?.damaged[receipt.article] ?? 0,
                required: true,
              },
              { name: 'notes', label: 'Nota de revisión', type: 'textarea', required: true },
            ]}
            onSubmit={async (values) => {
              await app.run('v4', {
                action: 'review_receipt',
                receiptId: receipt.id,
                article: receipt.article,
                ...values,
              });
              setReceipt(undefined);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
