import { TurnCorrectionButton } from './TurnCorrection.tsx';
import { requestStatus, withdrawBlock } from '../domain/withdraw-request.ts';
import { WithdrawButton } from './WithdrawButton.tsx';
import { closingCupPackageHints, openingCupPackageHints } from '../domain/closing-hints.ts';
import { legacyOpeningNeedsReview } from '../domain/turn-review.ts';
import { isProfitLine } from '../domain/profit-distributions.ts';
import { ProfitMovements } from './ProfitDistributions.tsx';
import { PayrollApproval } from './Payroll.tsx';
import { reviewInbox } from '../domain/review-inbox.ts';
import { archivedShiftReview } from '../domain/closing-archive.ts';
import { OpeningVoidReview } from './OpeningVoids.tsx';
import { ReportedLossTime } from './ReportLoss.tsx';
import { liquidAlertLabels } from './LiquidAlerts.tsx';
import { operatingDay, recordBusinessDate, OPERATING_DAY_LABEL } from '../domain/operating-day.ts';
import { GlobalAuditReviewDialog, GlobalCountExpected } from './V5Inventory.tsx';
import { auditCanReview } from '../domain/operational-audit.ts';
import { compareRecordedOrder } from '../domain/sync-reconciliation.ts';
import { syncOrderId } from '../domain/engine.ts';
import { openingContext } from '../domain/payroll.ts';
import { addDays, businessDay } from '../domain/business-date.ts';
import { countHasDifferences } from '../domain/engine.ts';
import { V4Mermas } from './V4Mermas.tsx';
import { useState } from 'react';
import { articles, currentPayments, paymentMethod } from '../domain/engine.ts';
import { useApp } from '../lib/store.tsx';
import { CancelShiftButton } from './CancelShift.tsx';
import {
  Badge,
  Empty,
  Panel,
  date,
  money,
  stateNames,
  Modal,
  FieldsForm,
  type Field,
} from './components.tsx';
import type { CommandType } from '../domain/types.ts';
import {
  adminRequests,
  pendingSince,
  requestCategories,
  requestLabels,
  shiftRequestLabel,
} from '../domain/requests.ts';
import { ChangeRequestCard } from './ChangeLog.tsx';
import { TurnReview } from './TurnReview.tsx';
import { Money } from './Money.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { ExpenseApproval } from './ExpenseApproval.tsx';
import { SupplySurplusReview } from './SupplySurplusReview.tsx';
import { ReceiptReviewCard } from './ReceiptReviewCard.tsx';
import { ReceiveMerchandise, remainingMerchandise } from './Merchandise.tsx';
import { purchaseInventoryText } from './PurchaseForm.tsx';
import { purchaseForExpense } from '../domain/expense-correction.ts';
import { openingItemsField } from './CashAudit.tsx';
export function Control(props: { onHistory: () => void; initialCategory?: keyof typeof requestCategories }) {
  const app = useApp();
  const [tab, setTab] = useState('reviews');
  const lastCompleteMonth = addDays(operatingDay(app.data!.state.settings[0]).slice(0, 7) + '-01', -1).slice(
    0,
    7,
  );
  const [month, setMonth] = useState(lastCompleteMonth);
  const firstCounts = app.data!.state.counts.filter(
    (count) =>
      count.blindAttempt === 1 &&
      month <= lastCompleteMonth &&
      recordBusinessDate(app.data!.state, count).slice(0, 7) === month,
  );

  const receivedCounts = app.data!.state.counts.filter(
    (count) =>
      count.blindAttempt === 1 &&
      ['opening', 'closing'].includes(count.kind) &&
      count.by !== app.data!.actor.id &&
      app.data!.state.shifts.some((shift) => shift.id === count.shiftId && shift.status === 'open'),
  );
  if (!app.data!.state.settings[0].v4Enabled) return <LegacyControl {...props} />;
  return (
    <div className="page-stack">
      {receivedCounts.length > 0 && (
        <Panel title="Conteos recién recibidos">
          {receivedCounts.map((count) => {
            const shift = app.data!.state.shifts.find((item) => item.id === count.shiftId);
            return (
              <article className="request-card" key={count.id}>
                <Badge tone={countHasDifferences(count) ? 'orange' : 'green'}>
                  {countHasDifferences(count) ? 'Con diferencias' : 'Coincidió'}
                </Badge>
                <h3>{count.kind === 'opening' ? 'Primer conteo de apertura' : 'Primer conteo de cierre'}</h3>
                <p>
                  Turno del {date(shift?.openedAt ?? shift?.requestedAt)}
                  {shift?.closedAt ? ` a ${date(shift.closedAt)}` : ' · en curso'} · Conteo: {date(count.at)}
                </p>
                {count.cash !== undefined && (
                  <p>
                    Efectivo contado: {money(count.cash)} · Debería haber: {money(count.expectedCash ?? 0)}
                  </p>
                )}
                <a href={'#review?registro=' + count.shiftId}>Ver conteo del turno</a>
              </article>
            );
          })}
        </Panel>
      )}

      <div className="tabs">
        <button className={tab === 'reviews' ? 'active' : ''} onClick={() => setTab('reviews')}>
          Revisiones
        </button>
        <button className={tab === 'mermas' ? 'active' : ''} onClick={() => setTab('mermas')}>
          Pérdidas y recuperaciones
        </button>
      </div>
      {tab === 'mermas' ? <V4Mermas /> : <LegacyControl {...props} />}
      <Panel title="Coincidencia en el primer conteo">
        <p>{OPERATING_DAY_LABEL}</p>
        <div className="form-grid">
          <label className="field">
            Mes completo
            <input
              type="month"
              max={lastCompleteMonth}
              value={month}
              onChange={(e) => setMonth(e.target.value)}
            />
          </label>
        </div>
        <p>Incluye todos los turnos con primer conteo del período seleccionado.</p>
        <div className="first-count-cards">
          {(['opening', 'closing'] as const).map((kind) => {
            const counts = firstCounts.filter((count) => count.kind === kind);
            const matched = counts.filter((count) => !countHasDifferences(count)).length;
            const percentage = counts.length ? Math.round((matched * 100) / counts.length) : undefined;
            const settings = app.data!.state.settings[0];
            const tone =
              percentage === undefined
                ? 'neutral'
                : percentage >= (settings.firstCountGood ?? 90)
                  ? 'good'
                  : percentage >= (settings.firstCountWarning ?? 70)
                    ? 'warning'
                    : 'low';
            const label = kind === 'opening' ? 'Aperturas' : 'Cierres';
            return (
              <article key={kind} className="first-count-card" data-tone={tone}>
                <h3>{label}</h3>
                {percentage === undefined ? (
                  <p>Sin conteos en el período</p>
                ) : (
                  <>
                    <strong>{percentage} %</strong>
                    <progress
                      max={100}
                      value={percentage}
                      aria-label={'Coincidencia en ' + label.toLowerCase()}
                    />
                    <small>
                      {matched} de {counts.length} {counts.length === 1 ? 'turno' : 'turnos'}
                    </small>
                  </>
                )}
              </article>
            );
          })}
        </div>
      </Panel>
    </div>
  );
}

function LegacyControl({
  onHistory,
  initialCategory,
}: {
  onHistory: () => void;
  initialCategory?: keyof typeof requestCategories;
}) {
  const app = useApp(),
    { state, actor, profiles } = app.data!,
    [filter, setFilter] = useState('pending'),
    [error, setError] = useState(''),
    [reconcile, setReconcile] = useState<{ requestId: string; approve: boolean } | null>(null);
  const [category, setCategory] = useState<keyof typeof requestCategories | 'mine'>(
    initialCategory ?? 'mine',
  );
  const [globalAuditRequestId, setGlobalAuditRequestId] = useState<string>();
  const [shiftId, setShiftId] = useState<string>();
  const [transferId, setTransferId] = useState<string>();
  const [packageHint, setPackageHint] = useState<{ kind: 'opening' | 'closing'; sizeId: string }>();
  const [action, setAction] = useState<{
    title: string;
    command: CommandType;
    payload: Record<string, unknown>;
    fields: Field[];
  }>();
  const reviewWithNote = (title: string, payload: Record<string, unknown>) =>
    setAction({
      title,
      command: 'review_shift',
      payload,
      fields: [{ name: 'notes', label: 'Nota de resolución', type: 'textarea', required: true }],
    });
  const entries = adminRequests(state);
  const globalAuditRequest = state.requests.find(({ id }) => id === globalAuditRequestId);
  const globalAuditCount = state.counts.find(
    ({ id, global }) => global && id === globalAuditRequest?.referenceId,
  );
  const inbox = reviewInbox(state, actor, profiles, entries);
  const myEffects = new Map(inbox.actionable.map((task) => [task.entry.item.id, task.effect]));
  const isMine = category === 'mine';
  const mineProfitIds = isMine
    ? new Set(
        inbox.actionable
          .filter(({ entry }) => entry.source === 'transfer' && isProfitLine(entry.item))
          .map(({ entry }) => entry.item.id),
      )
    : undefined;
  const visible = (
    isMine
      ? inbox.actionable.map(({ entry }) => entry)
      : entries.filter((item) => (filter === 'all' || item.pending) && item.category === category)
  ).filter((item) => item.source !== 'transfer' || !isProfitLine(item.item));
  const entryOrderId = (entry: (typeof entries)[number]) =>
    entry.source === 'request' && entry.item.originalCommand
      ? syncOrderId(entry.item.originalCommand)
      : undefined;
  const groups =
    category === 'sync'
      ? [
          ...visible
            .reduce((map, entry) => {
              const key = entryOrderId(entry) ?? entry.item.id;
              map.set(key, [...(map.get(key) ?? []), entry]);
              return map;
            }, new Map<string, typeof visible>())
            .values(),
        ]
      : [visible];
  const perform = async (command: CommandType, payload: Record<string, unknown>) => {
    setError('');
    try {
      const result = await app.run(command, payload, { onlineOnly: true });
      app.toast(result.message);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const resolve = async (requestId: string, approve: boolean) => {
    const request = state.requests.find((item) => item.id === requestId);
    const auditCount = state.counts.find((c) => c.id === request?.referenceId && c.auditScope);
    if (auditCount) {
      setAction({
        title: approve ? 'Aprobar arqueo' : 'Rechazar arqueo',
        command: 'resolve_request',
        payload: { requestId, approve },
        fields: [{ name: 'notes', label: 'Motivo de la revisión', type: 'textarea', required: true }],
      });
      return;
    }
    if (request?.type === 'sync') {
      setReconcile({ requestId, approve });
      return;
    }
    const shift =
      request?.type === 'damage'
        ? state.shifts.find(
            (item) =>
              item.closingReview?.status === 'pending' &&
              (request.referenceId === item.id ||
                (!request.referenceId &&
                  item.openedAt &&
                  item.closedAt &&
                  request.at >= item.openedAt &&
                  request.at <= item.closedAt)),
          )
        : undefined;
    const closing = shift ? { shiftId: shift.id, reviewClosing: true } : {};
    if (approve && request?.type === 'damage' && state.settings[0].v4Enabled) {
      setAction({
        title: 'Aprobar daño reportado',
        command: 'resolve_request',
        payload: { requestId, approve, ...closing },
        fields: [
          {
            name: 'canRecover',
            label: '¿Se puede recuperar el producto o el dinero?',
            type: 'select',
            value: 'no',
            required: true,
            options: [
              { value: 'no', label: 'No se puede recuperar' },
              { value: 'yes', label: 'Sí' },
            ],
          },
        ],
      });
      return;
    }
    try {
      const result = await app.run('resolve_request', {
        requestId,
        approve,
        ...closing,
      });
      app.toast(
        approve
          ? request?.type === 'void'
            ? result.message
            : 'Solicitud aprobada.'
          : 'Solicitud rechazada.',
      );
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="page-stack">
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <div className="tabs" aria-label="Categorías de revisión">
        <button className={isMine ? 'active' : ''} aria-pressed={isMine} onClick={() => setCategory('mine')}>
          Para mí · {inbox.actionable.length}
        </button>
        {(Object.entries(requestCategories) as [keyof typeof requestCategories, string][]).map(
          ([key, label]) => (
            <button
              className={category === key ? 'active' : ''}
              aria-pressed={category === key}
              key={key}
              onClick={() => setCategory(key)}
            >
              {label} · {entries.filter((entry) => entry.category === key && entry.pending).length}
            </button>
          ),
        )}
      </div>
      <Panel
        title={isMine ? 'Para mí' : requestCategories[category]}
        action={
          <div className="button-row">
            {category === 'shifts' && (
              <button className="button secondary" onClick={onHistory}>
                Historial y período de ensayo
              </button>
            )}
            {!isMine && (
              <select
                aria-label="Estado de la solicitud"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="pending">Pendientes</option>
                <option value="all">Todas</option>
              </select>
            )}
          </div>
        }
      >
        {category === 'profits' && (
          <ProfitMovements
            reviewFilter={filter === 'all' ? 'all' : 'pending'}
            hasOtherMovements={visible.length > 0}
          />
        )}
        {!!mineProfitIds?.size && <ProfitMovements reviewFilter="pending" reviewIds={mineProfitIds} />}
        {(isMine || category === 'payments') &&
          visible.some((entry) => entry.source === 'sale_transfer' && entry.pending) && (
            <div className="button-row">
              <button
                type="button"
                className="button secondary"
                disabled={!app.online}
                onClick={() =>
                  setAction({
                    title: 'Verificar todas las anteriores a una fecha',
                    command: 'review_shift',
                    payload: { action: 'verify_transfers_before' },
                    fields: [
                      { name: 'before', label: 'Anteriores a', type: 'date', required: true },
                      { name: 'notes', label: 'Nota de verificación', type: 'textarea', required: true },
                    ],
                  })
                }
              >
                Verificar todas las anteriores…
              </button>
            </div>
          )}
        {visible.length ? (
          <div className="requests-list">
            {groups.map((group, groupIndex) => (
              <section className="page-stack" key={groupIndex}>
                {category === 'sync' && (
                  <h3>
                    Pedido #
                    {state.orders.find((o) => o.id === entryOrderId(group[0]))?.number ?? 'sin referencia'} ·{' '}
                    {group.length} {group.length === 1 ? 'intento' : 'intentos'}
                  </h3>
                )}
                {group.map((entry) => {
                  if (entry.source === 'receipt')
                    return <ReceiptReviewCard key={entry.item.id} receipt={entry.item} />;
                  if (entry.source === 'request') {
                    const request = entry.item;
                    if (request.supplySurplus) {
                      return (
                        <RequestCard
                          key={request.id}
                          pending={entry.pending}
                          at={entry.at}
                          status={request.status}
                          title="Revisar insumo con más de lo esperado"
                        >
                          <SupplySurplusReview request={request} />
                        </RequestCard>
                      );
                    }
                    if (request.openingVoid) return <OpeningVoidReview key={request.id} request={request} />;
                    if (request.change) return <ChangeRequestCard key={request.id} request={request} />;
                    const auditCount =
                      request.type === 'difference'
                        ? state.counts.find((c) => c.id === request.referenceId && (c.global || c.auditScope))
                        : undefined;
                    const original = request.type === 'sync' ? request.originalCommand : undefined;
                    const sale = original
                      ? state.orders.find((order) => order.id === syncOrderId(original))
                      : ['payment_change', 'void', 'unpaid'].includes(request.type)
                        ? state.orders.find((order) => order.id === request.referenceId)
                        : undefined;
                    const turn = state.shifts.find((shift) => shift.id === sale?.shiftId);
                    const payment =
                      sale &&
                      currentPayments(state.payments).find(
                        (item) => item.orderId === sale.id && item.amount > 0,
                      );
                    const own =
                      (auditCount?.auditScope && !auditCanReview(state, actor.id, auditCount)) ||
                      (auditCount?.global && request.by === actor.id) ||
                      (request.type === 'void' &&
                        (request.by === actor.id ||
                          sale?.sellerId === actor.id ||
                          sale?.cashierId === actor.id ||
                          state.payments.some(
                            (item) => item.orderId === sale?.id && item.cashierId === actor.id,
                          ))) ||
                      (request.type === 'courtesy_excess' && request.by === actor.id);
                    const paymentAction = (approve: boolean) => {
                      if (!turn) return;
                      setAction({
                        title: approve
                          ? 'Aplicar cambio de medio de pago'
                          : 'Rechazar cambio de medio de pago',
                        command: 'review_shift',
                        payload: {
                          shiftId: turn.id,
                          requestId: request.id,
                          action: approve ? 'correct_payment' : 'reject_payment_change',
                        },
                        fields: [
                          ...(approve
                            ? [
                                {
                                  name: 'method',
                                  label: 'Medio de pago correcto',
                                  type: 'select' as const,
                                  required: true,
                                  options: [
                                    { value: 'cash', label: 'Efectivo' },
                                    ...state.locations
                                      .filter(
                                        (item) => item.active && item.type === 'bank' && item.receivesSales,
                                      )
                                      .map((item) => ({ value: `transfer:${item.id}`, label: item.name })),
                                  ],
                                },
                              ]
                            : []),
                          { name: 'notes', label: 'Motivo', type: 'textarea', required: true },
                        ],
                      });
                    };
                    const ordinary = !['payment_change', 'shift_explanation', 'change'].includes(
                      request.type,
                    );
                    return (
                      <RequestCard
                        pending={entry.pending}
                        effect={isMine ? myEffects.get(entry.item.id) : undefined}
                        key={request.id}
                        title={
                          auditCount?.global
                            ? entry.pending
                              ? 'Arqueo global por aprobar'
                              : 'Arqueo global'
                            : auditCount?.auditScope
                              ? 'Arqueo por aprobar'
                              : request.liquidAlert
                                ? liquidAlertLabels[request.liquidAlert.kind]
                                : requestLabels[request.type]
                        }
                        status={requestStatus(request)}
                        at={request.at}
                      >
                        <p>{request.notes}</p>
                        {auditCount && !auditCount.global && (
                          <div>
                            {auditCount.cutoffAt && <p>Corte del conteo · {date(auditCount.cutoffAt)}</p>}
                            <GlobalCountExpected countId={auditCount.id} />
                          </div>
                        )}
                        {original && (
                          <>
                            <p>
                              Operación {original.sequence}
                              {typeof original.payload.expectedTotal === 'number' &&
                                ` · Total al intentar cobrar: ${money(original.payload.expectedTotal)}`}
                            </p>
                            <div className="notice info">
                              <p>{compareRecordedOrder(state, original, syncOrderId(original)).reason}</p>
                              <p>
                                {
                                  state.requests.filter(
                                    (r) =>
                                      r.type === 'sync' &&
                                      r.status === 'pending' &&
                                      r.originalCommand &&
                                      syncOrderId(r.originalCommand) === syncOrderId(original),
                                  ).length
                                }{' '}
                                intentos pendientes de este pedido.
                              </p>
                              <button
                                className="button small secondary"
                                disabled={!app.online}
                                onClick={async () => {
                                  try {
                                    const requestIds = state.requests
                                      .filter(
                                        (r) =>
                                          r.type === 'sync' &&
                                          r.status === 'pending' &&
                                          r.originalCommand &&
                                          syncOrderId(r.originalCommand) === syncOrderId(original),
                                      )
                                      .map((r) => r.id);
                                    const result = await app.run('v4', { action: 'sync_check', requestIds });
                                    app.toast(result.message);
                                  } catch (e) {
                                    setError((e as Error).message);
                                  }
                                }}
                              >
                                Comprobar registros del pedido
                              </button>
                            </div>
                          </>
                        )}
                        {sale && (
                          <p>
                            Pedido #{sale.number} · {money(sale.total)}
                            {original && payment ? ` · Cobro registrado: ${money(payment.amount)}` : ''}
                          </p>
                        )}
                        {request.type === 'void' && sale && (
                          <div className="notice info">
                            <p>
                              {request.voidReason ?? request.notes}
                              {request.voidReason && request.notes ? ` · ${request.notes}` : ''}
                            </p>
                            <p>
                              Venta {date(sale.paidAt ?? sale.createdAt)} · Solicitud {date(request.at)}
                            </p>
                            <p>Ventas de los mismos productos en ese intervalo</p>
                            {state.orders
                              .filter(
                                (o) =>
                                  o.id !== sale.id &&
                                  o.status !== 'cancelled' &&
                                  o.status !== 'voided' &&
                                  (o.paidAt ?? o.createdAt) >= (sale.paidAt ?? sale.createdAt) &&
                                  (o.paidAt ?? o.createdAt) <= request.at &&
                                  o.lines.some((line) =>
                                    sale.lines.some(
                                      (original) =>
                                        original.sizeId === line.sizeId &&
                                        JSON.stringify(original.flavorIds ?? [original.flavorId]) ===
                                          JSON.stringify(line.flavorIds ?? [line.flavorId]),
                                    ),
                                  ),
                              )
                              .map((o) => (
                                <p key={o.id}>
                                  #{o.number} · {date(o.paidAt ?? o.createdAt)} · {money(o.total)}
                                </p>
                              ))}
                          </div>
                        )}
                        {payment && request.type === 'payment_change' && (
                          <p>
                            Pago actual ·{' '}
                            {paymentMethod(payment) === 'cash'
                              ? 'Efectivo'
                              : (state.locations.find((item) => item.id === payment.accountId)?.name ??
                                'Transferencia')}
                          </p>
                        )}
                        {request.article && (
                          <p>
                            {articles(state).find((x) => x.id === request.article)?.name} · {request.quantity}
                          </p>
                        )}
                        {request.diagnosis && <p>{request.diagnosis}</p>}
                        {request.reportedLoss && (
                          <>
                            <p>
                              {request.reportedLoss.description} · {request.reportedLoss.reason} · Costo
                              estimado {money(Math.round(request.reportedLoss.estimatedCost))}
                            </p>
                            <ReportedLossTime loss={request.reportedLoss} />
                          </>
                        )}
                        {request.response && (
                          <p>
                            {request.response.notes} · {date(request.response.at)}
                          </p>
                        )}
                        {request.resolutionNotes && <p>{request.resolutionNotes}</p>}
                        <div className="request-footer">
                          <small>
                            {request.reportedLoss
                              ? 'Reporte de pérdida'
                              : profiles.find((person) => person.id === request.by)?.name}
                          </small>
                          <div className="button-row">
                            {request.evidenceId && <EvidenceButton id={request.evidenceId} />}
                            {request.type === 'payment_change' && entry.pending && turn && (
                              <>
                                <button
                                  className="button small secondary"
                                  disabled={!app.online}
                                  onClick={() => paymentAction(false)}
                                >
                                  Rechazar
                                </button>
                                <button
                                  className="button small primary"
                                  disabled={
                                    !app.online ||
                                    !payment ||
                                    (!!turn.closingFlow && turn.closingReview?.status === 'approved')
                                  }
                                  onClick={() => paymentAction(true)}
                                >
                                  Aplicar cambio
                                </button>
                              </>
                            )}
                            {request.type === 'shift_explanation' && request.referenceId && (
                              <button
                                className="button small secondary"
                                onClick={() => setShiftId(request.referenceId)}
                              >
                                Ver turno
                              </button>
                            )}
                            {auditCount?.global && (
                              <button
                                type="button"
                                className={
                                  entry.pending && !own ? 'button small primary' : 'button small secondary'
                                }
                                onClick={() => setGlobalAuditRequestId(request.id)}
                              >
                                {entry.pending && !own ? 'Revisar arqueo' : 'Ver arqueo'}
                              </button>
                            )}
                            {entry.pending && !withdrawBlock(state, actor, request) && (
                              <WithdrawButton requestId={request.id} label={requestLabels[request.type]} />
                            )}
                            {ordinary &&
                              !auditCount?.global &&
                              entry.pending &&
                              (own ? (
                                <small>Debe revisarla otro admin</small>
                              ) : (
                                <>
                                  {(request.type !== 'difference' || auditCount) && (
                                    <button
                                      className="button small secondary"
                                      disabled={!app.online}
                                      onClick={() => void resolve(request.id, false)}
                                    >
                                      {original ? 'Descartar' : 'Rechazar'}
                                    </button>
                                  )}
                                  <button
                                    className="button small primary"
                                    disabled={!app.online}
                                    onClick={() => void resolve(request.id, true)}
                                  >
                                    {original
                                      ? 'Volver a registrar'
                                      : request.type === 'difference'
                                        ? auditCount
                                          ? 'Aprobar…'
                                          : 'Aceptar explicación'
                                        : 'Aprobar'}
                                  </button>
                                </>
                              ))}
                          </div>
                        </div>
                      </RequestCard>
                    );
                  }
                  if (entry.source === 'sale_transfer') {
                    const payment = entry.item;
                    if (isMine) {
                      const pending = entries.flatMap((item) =>
                        item.source === 'sale_transfer' && item.shift.id === entry.shift.id && item.pending
                          ? [item.item]
                          : [],
                      );
                      const count = pending.length;
                      const amount = pending.reduce((sum, item) => sum + item.amount, 0);
                      const at = entry.shift.openedAt ?? entry.shift.requestedAt;
                      return (
                        <RequestCard
                          key={entry.shift.id + ':transferencias'}
                          pending
                          at={at}
                          status="pending"
                          title={`${count} ${count === 1 ? 'transferencia pendiente' : 'transferencias pendientes'} · ${money(amount)}`}
                        >
                          <button
                            type="button"
                            className="button small secondary"
                            onClick={() => setShiftId(entry.shift.id)}
                          >
                            Ver detalle del turno
                          </button>
                          {pending.map((transfer) => (
                            <div className="button-row" key={transfer.id}>
                              <span>
                                {money(transfer.amount)} · Pedido #
                                {state.orders.find((order) => order.id === transfer.orderId)?.number ?? '—'}
                                {transfer.reference && ` · Ref. ${transfer.reference}`}
                              </span>
                              <button
                                type="button"
                                className="button small secondary"
                                disabled={!app.online}
                                onClick={() =>
                                  void perform('review_shift', {
                                    shiftId: entry.shift.id,
                                    action: 'verify_transfer',
                                    paymentId: transfer.id,
                                  })
                                }
                              >
                                Verificar transferencia
                              </button>
                            </div>
                          ))}
                        </RequestCard>
                      );
                    }
                    const decision = entry.shift.operationsReview?.verifiedTransfers?.[payment.id];
                    const account = state.locations.find((item) => item.id === payment.accountId);
                    return (
                      <RequestCard
                        pending={entry.pending}
                        effect={isMine ? myEffects.get(entry.item.id) : undefined}
                        key={payment.id}
                        title={account?.name ?? 'Transferencia'}
                        at={payment.at}
                        status={
                          decision?.missing
                            ? 'disputed'
                            : decision || !entry.pending
                              ? 'confirmed'
                              : 'pending'
                        }
                      >
                        <p>
                          {money(payment.amount)} · Pedido #
                          {state.orders.find((order) => order.id === payment.orderId)?.number ?? '—'}
                          {payment.reference && ` · Ref. ${payment.reference}`}
                        </p>
                        {decision?.notes && <p>{decision.notes}</p>}
                        {!decision && entry.pending && (
                          <button
                            className="button small primary"
                            disabled={!app.online}
                            onClick={() =>
                              void perform('review_shift', {
                                shiftId: entry.shift.id,
                                action: 'verify_transfer',
                                paymentId: payment.id,
                              })
                            }
                          >
                            Confirmar transferencia
                          </button>
                        )}
                      </RequestCard>
                    );
                  }
                  if (entry.source === 'inventory_count') {
                    return (
                      <RequestCard
                        pending={entry.pending}
                        effect={isMine ? myEffects.get(entry.item.id) : undefined}
                        key={entry.item.id}
                        title="Conteo de inventario"
                        at={entry.at}
                        status={entry.pending ? 'pending' : 'reviewed'}
                      >
                        <p>{profiles.find((person) => person.id === entry.item.by)?.name}</p>
                        {entry.pending && (
                          <button
                            className="button small primary"
                            disabled={!app.online}
                            onClick={() =>
                              reviewWithNote('Cerrar diferencia de arqueo', {
                                shiftId: entry.shift.id,
                                countId: entry.item.id,
                                action: 'resolve_count',
                              })
                            }
                          >
                            Cerrar diferencia de arqueo
                          </button>
                        )}
                        <button className="button small secondary" onClick={() => setShiftId(entry.shift.id)}>
                          Revisar conteo
                        </button>
                      </RequestCard>
                    );
                  }
                  if (entry.source === 'shift') {
                    const shift = entry.item;
                    const requested = shift.status === 'requested';
                    const context = requested
                      ? openingContext(state, shift, profiles, new Date().toISOString())
                      : undefined;
                    const closingCount = state.counts.find((count) => count.id === shift.closingCountId);
                    const showClosingHint = !!closingCount && shift.status === 'closed';
                    const hint =
                      actor.id === shift.cashierId || !entry.pending
                        ? undefined
                        : showClosingHint
                          ? closingCupPackageHints(state, shift, closingCount)[0]
                          : ['review', 'authorized'].includes(shift.blindOpening?.status ?? '')
                            ? openingCupPackageHints(state, shift)[0]
                            : undefined;
                    return (
                      <RequestCard
                        pending={entry.pending}
                        effect={isMine ? myEffects.get(entry.item.id) : undefined}
                        key={shift.id}
                        title={shiftRequestLabel(shift)}
                        status={entry.pending ? 'pending' : 'reviewed'}
                        at={entry.at}
                      >
                        <p>{profiles.find((person) => person.id === shift.cashierId)?.name}</p>
                        {archivedShiftReview(state, shift) && legacyOpeningNeedsReview(state, shift) && (
                          <button
                            className="button small primary"
                            disabled={!app.online}
                            onClick={() =>
                              reviewWithNote('Cerrar revisión de apertura', {
                                shiftId: shift.id,
                                action: 'resolve_opening',
                              })
                            }
                          >
                            Cerrar revisión de apertura
                          </button>
                        )}
                        {hint && (
                          <div className="notice info">
                            <p>{hint.label}</p>
                            <button
                              className="button small secondary"
                              disabled={!app.online}
                              onClick={() => {
                                setPackageHint({
                                  kind: showClosingHint ? 'closing' : 'opening',
                                  sizeId: hint.sizeId,
                                });
                                setShiftId(shift.id);
                              }}
                            >
                              Agregar apertura
                            </button>
                          </div>
                        )}
                        {shift.cancellation ? (
                          <p>Motivo de anulación · {shift.cancellation.notes}</p>
                        ) : requested ? (
                          <>
                            {context && <p className="notice info">{context}</p>}
                            <button
                              className="button small primary"
                              disabled={!app.online}
                              onClick={() =>
                                setAction({
                                  title: 'Autorizar turno',
                                  command: 'authorize_shift',
                                  payload: { shiftId: shift.id },
                                  fields: [
                                    {
                                      name: 'base',
                                      label: 'Base inicial si no hay saldo anterior',
                                      type: 'money',
                                      min: 0,
                                      value: 0,
                                      required: true,
                                    },
                                    openingItemsField(state),
                                  ],
                                })
                              }
                            >
                              Autorizar turno
                            </button>
                          </>
                        ) : (
                          <button className="button small primary" onClick={() => setShiftId(shift.id)}>
                            {isMine && shift.v4Reviews?.at(-1)?.status === 'pending'
                              ? 'Aprobar propuesta'
                              : 'Revisar turno'}
                          </button>
                        )}
                        {actor.role === 'admin' && (
                          <CancelShiftButton state={state} shift={shift} className="button small secondary" />
                        )}
                        {!shift.cancellation && <TurnCorrectionButton shift={shift} />}
                      </RequestCard>
                    );
                  }
                  if (entry.source === 'payroll') {
                    return <PayrollApproval key={entry.item.id} liquidation={entry.item} />;
                  }
                  if (entry.source === 'shipment') {
                    return (
                      <RequestCard
                        key={entry.item.id}
                        pending
                        at={entry.at}
                        status="pending"
                        title="Recibir mercancía de la compra"
                      >
                        <p>{purchaseInventoryText(state, remainingMerchandise(state, entry.item))}</p>
                        <ReceiveMerchandise shipment={entry.item} />
                      </RequestCard>
                    );
                  }
                  if (entry.source === 'expense') {
                    const purchase = purchaseForExpense(state, entry.item);
                    const expense = entry.item;
                    return (
                      <RequestCard
                        pending={entry.pending}
                        effect={isMine ? myEffects.get(entry.item.id) : undefined}
                        key={expense.id}
                        title={`Gasto · ${expense.category}`}
                        status={expense.status}
                        at={expense.at}
                      >
                        <p>
                          {expense.supplier} · {money(expense.amount)}
                        </p>
                        {expense.source === 'treasury' && (
                          <p>{state.locations.find((account) => account.id === expense.locationId)?.name}</p>
                        )}
                        {expense.notes && <p>{expense.notes}</p>}
                        {purchase && ['in_transit', 'partial'].includes(purchase.status) && (
                          <p>La mercancía entra al inventario cuando se registre la recepción.</p>
                        )}
                        <div className="button-row">
                          {purchase && ['in_transit', 'partial'].includes(purchase.status) && (
                            <ReceiveMerchandise shipment={purchase} label="Recibir ahora" />
                          )}
                          {expense.evidenceId && <EvidenceButton id={expense.evidenceId} />}
                          <ExpenseApproval
                            expense={expense}
                            onDecision={(approve) =>
                              void perform('approve_expense', { expenseId: expense.id, approve })
                            }
                          />
                        </div>
                      </RequestCard>
                    );
                  }
                  const transfer = entry.item;
                  return (
                    <RequestCard
                      pending={entry.pending}
                      effect={isMine ? myEffects.get(entry.item.id) : undefined}
                      key={transfer.id}
                      title={
                        transfer.type === 'profit'
                          ? 'Retiro de utilidades'
                          : transfer.type === 'reimbursement'
                            ? 'Reembolso'
                            : 'Traslado de efectivo'
                      }
                      status={transfer.status}
                      at={transfer.at}
                    >
                      <p>
                        {transfer.notes}
                        {!transfer.blindReceipt && ` · ${money(transfer.amount)}`}
                      </p>
                      <button className="button small primary" onClick={() => setTransferId(transfer.id)}>
                        Ver movimiento
                      </button>
                    </RequestCard>
                  );
                })}
              </section>
            ))}
          </div>
        ) : category !== 'profits' && !mineProfitIds?.size ? (
          <Empty
            title={filter === 'pending' ? 'Sin solicitudes pendientes' : 'Sin solicitudes en esta vista'}
          />
        ) : null}
      </Panel>

      {isMine && inbox.waiting.length > 0 && (
        <Panel title="Esperando a otros">
          <div className="requests-list">
            {inbox.waiting.map(({ key, entry, title, effect, assignees }) => {
              const names = assignees
                .map((id) => profiles.find((profile) => profile.id === id)?.name)
                .filter(Boolean);
              const globalAudit =
                entry.source === 'request' &&
                entry.item.type === 'difference' &&
                !entry.item.supplySurplus &&
                !entry.item.liquidAlert &&
                state.counts.some((count) => count.global && count.id === entry.item.referenceId);
              return (
                <article key={key}>
                  <h3>{title}</h3>
                  <p>
                    {names.length ? 'Le toca a ' + names.join(' o ') + ': ' : ''}
                    {effect}.
                  </p>
                  <small>Pendiente desde {date(entry.at)}</small>
                  {globalAudit && (
                    <button
                      type="button"
                      className="button small secondary"
                      onClick={() => setGlobalAuditRequestId(entry.item.id)}
                    >
                      Ver arqueo
                    </button>
                  )}
                  {entry.source === 'request' && !withdrawBlock(state, actor, entry.item) && (
                    <div className="button-row">
                      <WithdrawButton requestId={entry.item.id} label={title} />
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </Panel>
      )}
      {globalAuditRequest && globalAuditCount && (
        <GlobalAuditReviewDialog
          key={globalAuditRequest.id}
          request={globalAuditRequest}
          count={globalAuditCount}
          canReview={
            globalAuditRequest.status === 'pending' &&
            globalAuditRequest.by !== actor.id &&
            (!globalAuditCount.auditScope || auditCanReview(state, actor.id, globalAuditCount))
          }
          onClose={() => setGlobalAuditRequestId(undefined)}
        />
      )}
      {shiftId && (
        <TurnReview
          key={shiftId}
          shiftId={shiftId}
          initialPackageHint={packageHint}
          onClose={() => {
            setShiftId(undefined);
            setPackageHint(undefined);
          }}
        />
      )}
      {transferId && (
        <Modal title="Detalle del movimiento" onClose={() => setTransferId(undefined)}>
          <Money transferId={transferId} />
        </Modal>
      )}
      {action && (
        <Modal title={action.title} onClose={() => setAction(undefined)}>
          <FieldsForm
            fields={action.fields}
            onCancel={() => setAction(undefined)}
            onSubmit={async ({ method: selected, canRecover, ...values }) => {
              const [method, accountId] = String(selected ?? '').split(':');
              const result = await app.run(
                action.command,
                {
                  ...action.payload,
                  ...values,
                  ...(canRecover !== undefined && { recoverable: canRecover === 'yes' }),
                  ...(selected ? { method, accountId } : {}),
                },
                { onlineOnly: true },
              );
              app.toast(result.message);
              setAction(undefined);
            }}
          />
        </Modal>
      )}
      {reconcile && (
        <Modal title="Conciliar operación pendiente" onClose={() => setReconcile(null)}>
          <p className="modal-intro">
            Primero comprueba los registros del pedido. Si coinciden, se concilian sin repetir cobros ni
            descontar inventario. Volver a registrar aplica únicamente una operación faltante en su turno
            original aún abierto. No reemplaza otra venta. Descartar conserva el intento y exige el motivo.
          </p>
          <FieldsForm
            fields={[
              {
                name: 'resolutionNotes',
                label: 'Explicación y verificación realizada',
                type: 'textarea',
                required: true,
              },
              ...(reconcile.approve
                ? [
                    {
                      name: 'verified',
                      label: 'Verifiqué el pedido, el dinero y la entrega y confirmo que debe registrarse',
                      type: 'checkbox' as const,
                      required: true,
                    },
                  ]
                : []),
            ]}
            onCancel={() => setReconcile(null)}
            submit={reconcile.approve ? 'Volver a registrar' : 'Descartar con explicación'}
            onSubmit={async (v) => {
              if (reconcile.approve)
                await app.run('v4', {
                  action: 'sync_reregister',
                  requestId: reconcile.requestId,
                  notes: v.resolutionNotes,
                  verified: v.verified,
                });
              else await app.run('resolve_request', { ...reconcile, ...v });
              setReconcile(null);
              app.toast('Conciliación registrada. La caja podrá continuar la sincronización.');
            }}
          />
        </Modal>
      )}
    </div>
  );
}

function RequestCard({
  pending,
  effect,
  title,
  status,
  at,
  children,
}: {
  title: string;
  status: string;
  at: string;
  pending: boolean;
  effect?: string;
  children: import('react').ReactNode;
}) {
  return (
    <article className={status === 'withdrawn' ? 'request-card withdrawn' : 'request-card'}>
      <div className="request-head">
        <div>
          <Badge tone={pending ? 'orange' : 'neutral'}>
            {stateNames[status] ?? (status === 'reviewed' ? 'Revisado' : status)}
          </Badge>
          <h3>{title}</h3>
        </div>
        <small>{effect ? 'Pendiente desde ' + date(at) : (pending && pendingSince(at)) || date(at)}</small>
      </div>
      {effect && <p>{effect}.</p>}
      {children}
    </article>
  );
}
