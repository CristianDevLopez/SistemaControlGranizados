import { ExpenseCorrectionActions, ShiftExpenseCorrections } from './ExpenseCorrections.tsx';
import { OpeningVoidReview } from './OpeningVoids.tsx';
import { GlobalCountExpected } from './V5Inventory.tsx';
import { operatingDay, shiftBusinessDate, OPERATING_DAY_LABEL } from '../domain/operating-day.ts';
import { V4Closing } from './V4Closing.tsx';
import { ShiftAuthorization } from './ShiftAuthorization.tsx';
import {
  openingCupPackageHints,
  openingCountWithPackages,
  openingReviewCount,
  previousShiftForOpening,
} from '../domain/closing-hints.ts';
import { ShiftTransfers } from './ShiftTransfers.tsx';
import { recognizedTurnLoss } from '../domain/mermas.ts';
import { servedCupLoss, unmeasuredServedComponents } from '../domain/v4-runtime.ts';
import { orderedFlavors } from '../domain/flavors.ts';
import { useState } from 'react';
import type { Shift } from '../domain/types.ts';
import { businessDay, periodStart } from '../domain/business-date.ts';
import {
  archivedRequest,
  archivedShiftReview,
  hasPosteriorClosingReview,
  rehearsalShift,
} from '../domain/closing-archive.ts';
import {
  articles,
  compensatedInventory,
  approvedInventoryUpdatesSince,
  isLegacyCoolerArticle,
  stockBalances,
  usesCupPackages,
  countHasDifferences,
  blindCountArticles,
  currentPayments,
  paymentMethod,
  reviewedClosingCashInDrawer,
} from '../domain/engine.ts';
import { inventoryOpenings } from '../domain/inventory.ts';
import {
  closingNeedsReview,
  legacyOpeningNeedsReview,
  reconciledCount,
  reviewCounts,
  reviewIsPending,
  saleExplanations,
  shiftSales,
} from '../domain/turn-review.ts';
import type { CommandType, Count, Payment } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import {
  Badge,
  Empty,
  FieldsForm,
  Modal,
  Panel,
  date,
  localDateTime,
  money,
  stateNames,
  type Field,
} from './components.tsx';

import { ClosingApprovalDialog, ClosingConfirmation } from './ClosingReview.tsx';
import { CountReviewDialog } from './CashAudit.tsx';
import { InventoryComparison } from './Today.tsx';
import { MermaReport } from './MermaReport.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { ExpenseApproval } from './ExpenseApproval.tsx';
import { SupplySurplusReview } from './SupplySurplusReview.tsx';

type Action = { title: string; command: CommandType; fields: Field[]; payload?: Record<string, unknown> };
const note = { name: 'notes', label: 'Nota', type: 'textarea', required: true } as const;
const digits = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 });

export function TurnReview({
  shiftId,
  onClose,
  initialPackageHint,
}: {
  shiftId?: string;
  onClose?: () => void;
  initialPackageHint?: { kind: 'opening' | 'closing'; sizeId: string };
} = {}) {
  const app = useApp();
  const { state, actor, profiles } = app.data!;
  const [selected, setSelected] = useState<string | null>(
    shiftId ?? new URLSearchParams(window.location.hash.split('?')[1]).get('registro'),
  );
  const [history, setHistory] = useState('recent');
  const [error, setError] = useState('');
  const [period, setPeriod] = useState('all');
  const [day, setDay] = useState(operatingDay(state.settings[0]));
  const [kind, setKind] = useState('all');
  const [status, setStatus] = useState('all');
  const [approvalCount, setApprovalCount] = useState<Count | null>(null);
  const [reviewCount, setReviewCount] = useState<Count | null>(null);
  const cutoff = state.settings[0].rehearsalBaseline;
  const candidateAudits = state.counts.filter(
    (count) =>
      count.kind === 'audit' &&
      Object.keys(count.items).length > 0 &&
      (!cutoff || (count.cutoffAt ?? count.at) > cutoff.at),
  );
  const pending = state.shifts.filter((shift) => reviewIsPending(state, shift));
  const rows = (
    history === 'pending'
      ? pending
      : state.shifts.filter((shift) =>
          history === 'rehearsal'
            ? rehearsalShift(state, shift)
            : !rehearsalShift(state, shift) && !shift.closingArchive,
        )
  )
    .filter((row) => {
      const counts = reviewCounts(state, row, history === 'rehearsal').filter(
        (count) => kind === 'all' || count.kind === kind,
      );
      const dates = counts.length
        ? counts.map((count) => count.cutoffAt ?? count.at)
        : kind === 'all'
          ? [row.closedAt ?? row.openedAt ?? row.requestedAt]
          : [];
      const datesForSearch = [
        shiftBusinessDate(state, row),
        businessDay(row.openedAt ?? row.requestedAt),
        ...(row.closedAt ? [businessDay(row.closedAt)] : []),
      ];
      if (
        !dates.length ||
        (period !== 'all' &&
          !datesForSearch.some((date) => periodStart(date, period) === periodStart(day, period)))
      )
        return false;
      if (status === 'review') return reviewIsPending(state, row);
      if (status === 'closed') return row.status === 'closed' && !reviewIsPending(state, row);
      if (status === 'difference') return counts.some(countHasDifferences);
      if (status === 'matched') return counts.some((count) => !countHasDifferences(count));
      return true;
    })
    .sort((a, b) => (b.openedAt ?? b.requestedAt).localeCompare(a.openedAt ?? a.requestedAt));
  const shift = state.shifts.find((item) => item.id === selected);
  const approvedCash = shift && reviewedClosingCashInDrawer(state, shift);
  const archived = !!shift && archivedShiftReview(state, shift);
  const counts = shift ? reviewCounts(state, shift, archived || history === 'rehearsal') : [];
  const filteredCounts = counts.filter((count) => kind === 'all' || count.kind === kind);
  const counted =
    counts.find((count) => count.id === shift?.closingCountId) ??
    counts.filter((count) => count.kind === 'closing' && !count.revisesId).at(-1);
  const explanations =
    shift && counted ? saleExplanations(state, reconciledCount(state, shift, counted)) : [];
  const sales = shift ? shiftSales(state, shift) : undefined;
  const openings = shift ? inventoryOpenings(state, shift) : [];
  const orders = state.orders.filter((order) => order.shiftId === shift?.id);
  const canReviewPayments = !archived && (!shift?.closingFlow || shift.closingReview?.status !== 'approved');
  const awaitsPaymentChanges = state.requests.some(
    (request) =>
      request.type === 'payment_change' &&
      request.status === 'pending' &&
      orders.some((order) => order.id === request.referenceId),
  );
  const orderName = (id: string) => orders.find((order) => order.id === id)?.number ?? id;
  const name = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? 'Usuario archivado';
  const locations = state.locations.filter(
    (item) => item.active && item.type === 'bank' && item.receivesSales,
  );
  const openingReview = shift?.blindOpening?.status;
  const historicalContingencyCount =
    shift?.status === 'closed' && shift.blindOpening?.audit
      ? state.counts.find(
          (item) =>
            item.kind === 'closing' && item.id === (shift.closingReview?.countId ?? shift.closingCountId),
        )
      : undefined;
  const supplySurpluses = state.requests.filter(
    (request) => request.supplySurplus && counts.some((item) => item.id === request.referenceId),
  );
  const supplySurplusSection = supplySurpluses.length > 0 && (
    <details open>
      <summary>Excedentes de insumos</summary>
      {supplySurpluses.map((request) => (
        <SupplySurplusReview key={request.id} request={request} readOnly={archived} />
      ))}
    </details>
  );
  const reviewContingencyButton = (
    <button
      className="button secondary"
      onClick={() =>
        setAction({
          title: 'Revisar apertura de contingencia',
          command: 'review_blind_opening',
          payload: { shiftId: shift?.id, action: 'review_contingency' },
          fields: [note],
        })
      }
    >
      {historicalContingencyCount
        ? 'Revisar contingencia con el conteo del cierre'
        : 'Revisar apertura de contingencia'}
    </button>
  );
  const priorShift = shift && previousShiftForOpening(state, shift);
  const priorCount = state.counts.find(
    (item) => item.id === (priorShift?.closingReview?.countId ?? priorShift?.closingCountId),
  );
  const openingCount = shift && openingReviewCount(state, shift);
  const updatedOpeningItems = openingCount
    ? approvedInventoryUpdatesSince(state, openingCount)
    : new Set<string>();
  const liveBalances = openingCount && updatedOpeningItems.size ? stockBalances(state) : {};
  const firstOpening = state.counts.find((item) => item.id === shift?.blindOpening?.countIds?.[0]);
  const openingHints = shift ? openingCupPackageHints(state, shift, openingCount) : [];
  const openingApproval = (): Action | null => {
    if (
      !shift ||
      !openingCount ||
      !['review', 'authorized'].includes(openingReview ?? '') ||
      shift.blindOpening?.audit ||
      shift.blindOpening?.scheduledAuditReviewId
    )
      return null;
    if (
      shift.operationsReview?.countResolutions?.[openingCount.id] &&
      shift.blindOpening?.reviewReason === 'audit'
    )
      return null;
    return {
      title: 'Aprobar conteo de apertura',
      command: 'review_blind_opening',
      fields: [
        {
          name: 'resolution',
          label: 'Qué ocurrió',
          type: 'select',
          required: true,
          options: [
            { value: 'previous_shortage', label: 'Faltó en el turno anterior' },
            {
              value: 'count_error',
              label:
                'Dejar el inventario en lo contado, sin pérdidas (algo se abrió sin registrar o se contó mal antes)',
            },
          ],
        },
        ...(openingCount.cash === undefined
          ? []
          : [
              {
                name: 'cash',
                label: 'Efectivo realmente contado',
                type: 'money' as const,
                value: openingCount.cash,
                required: true,
              },
            ]),
        ...Object.entries(openingCount.items)
          .filter(([key]) => !isLegacyCoolerArticle(key))
          .map(([key, value]): Field => ({
            name: key,
            label: openingCount.itemLabels?.[key] ?? key,
            type: 'number',
            value: updatedOpeningItems.has(key) ? undefined : value,
            hint: updatedOpeningItems.has(key) ? `Inventario aprobado: ${liveBalances[key] ?? 0}` : undefined,
            min: 0,
            max: 1000000,
            step: '1',
            required: !updatedOpeningItems.has(key),
          })),
        ...Object.entries(openingCount.differences ?? {})
          .filter(([, n]) => n > 0)
          .map(([article]): Field => ({
            name: 'reconcile:' + article,
            label:
              'Cruzar sobrante de ' +
              (openingCount.itemLabels?.[article] ?? article) +
              ' con pérdida abierta (opcional)',
            hint: 'Úsalo solo si lo que sobra es algo que antes se dio por perdido.',
            type: 'select',
            options: state.requests
              .filter((r) => r.merma?.article === article && ['open', 'partial'].includes(r.merma.state))
              .map((r) => ({
                value: r.id,
                label:
                  date(r.at) +
                  ' · ' +
                  (r.merma!.quantity - r.merma!.recoveries.reduce((n, x) => n + x.quantity, 0)) +
                  ' pendiente',
              })),
          })),
        { ...note, required: true },
      ],
      payload: { shiftId: shift.id, action: 'approve_count' },
    };
  };
  const initialOpeningHint =
    initialPackageHint?.kind === 'opening' &&
    openingHints.some((hint) => hint.sizeId === initialPackageHint.sizeId)
      ? initialPackageHint.sizeId
      : undefined;
  const [action, setAction] = useState<Action | null>(() => (initialOpeningHint ? openingApproval() : null));
  const [openingResolution, setOpeningResolution] = useState<Record<string, unknown>>({});
  const [selectedOpeningHints, setSelectedOpeningHints] = useState<string[]>(() =>
    initialOpeningHint ? [initialOpeningHint] : [],
  );
  const pendingOpeningApproval = archived ? null : openingApproval();
  // Apertura que un arqueo aprobado ya resolvió: solo falta terminar la revisión con una nota.
  const finishOpening: Action | null =
    !archived &&
    shift &&
    openingCount &&
    !pendingOpeningApproval &&
    ['review', 'authorized'].includes(openingReview ?? '') &&
    !shift.blindOpening?.audit &&
    !shift.blindOpening?.scheduledAuditReviewId &&
    shift.openingAuthorization?.mode !== 'contingency' &&
    shift.operationsReview?.countResolutions?.[openingCount.id]
      ? {
          title: 'Terminar revisión de apertura',
          command: 'review_blind_opening',
          payload: { shiftId: shift.id, action: 'finish_review' },
          fields: [note],
        }
      : null;
  // Con el turno abierto, terminar la revisión activa el arqueo programado para la apertura.
  const scheduledOpeningAudit = state.settings[0]?.nextOpeningAudit;
  const startsScheduledAudit =
    shift?.status === 'open' &&
    !!scheduledOpeningAudit &&
    !(scheduledOpeningAudit.onDate && scheduledOpeningAudit.onDate > businessDay());
  const finishOpeningNotice = finishOpening && (
    <div className="notice info">
      <strong>Apertura sin terminar</strong>
      <p>
        El arqueo de apertura ya se aprobó. Solo falta terminar la revisión; no mueve inventario ni plata.
        {startsScheduledAudit &&
          ' Hay un arqueo programado: al terminar empieza, y las ventas quedan en pausa hasta que la caja lo presente y un administrador lo apruebe.'}
      </p>
    </div>
  );
  const showOpeningApproval = () => {
    setSelectedOpeningHints([]);
    setAction(pendingOpeningApproval);
  };
  const requestAction = (
    title: string,
    method: string,
    fields: Field[],
    payload: Record<string, unknown> = {},
  ) =>
    setAction({
      title,
      command: 'review_shift',
      fields,
      payload: { action: method, shiftId: shift?.id, ...payload },
    });
  const fieldsForAudit = (): Field[] => [
    { name: 'cash', label: 'Incluir efectivo', type: 'checkbox' },
    {
      name: 'items',
      label: 'Artículos',
      type: 'multiselect',
      options: blindCountArticles(state).map((item) => ({ value: item.id, label: item.name })),
    },
  ];
  const correctPayment = (payment: Payment, requestId?: string) =>
    requestAction(
      'Corregir medio de pago',
      'correct_payment',
      [
        {
          name: 'method',
          type: 'select',
          label: 'Medio correcto',
          required: true,
          options: [
            { value: 'cash', label: 'Efectivo' },
            ...locations.map((location) => ({ value: `transfer:${location.id}`, label: location.name })),
          ],
        },
        note,
      ],
      { paymentId: payment.id, requestId },
    );
  const correction = (kind: 'open_bag' | 'open_package') =>
    setAction({
      title: kind === 'open_bag' ? 'Agregar apertura de bolsa' : 'Agregar apertura de paquete',
      command: kind,
      payload: {
        shiftId: shift?.id,
        correction: true,
        ...(shift?.closingReview?.status === 'pending' ? { reviewClosing: true } : {}),
      },
      fields: [
        {
          name: kind === 'open_bag' ? 'flavorId' : 'sizeId',
          label: kind === 'open_bag' ? 'Sabor' : 'Tamaño',
          type: 'select',
          required: true,
          options: (kind === 'open_bag'
            ? orderedFlavors(state.flavors)
            : state.sizes.filter(usesCupPackages)
          ).map((item) => ({ value: item.id, label: item.name })),
        },
        { name: 'openedAt', label: 'Fecha y hora de apertura (Colombia)', type: 'datetime-local' },
        note,
      ],
    });
  const run = async (command: CommandType, payload: Record<string, unknown>) => {
    setError('');
    try {
      const result = await app.run(command, payload, { onlineOnly: true });
      app.toast(result.message);
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  return (
    <div className="page-stack">
      {!shiftId && (
        <>
          <div className="page-toolbar">
            <div>
              <h2>Revisar turnos</h2>
              <p>Consulta conteos, verifica transferencias y resuelve diferencias de apertura y cierre.</p>
            </div>
            {candidateAudits.length > 0 && (
              <button
                className="button secondary"
                onClick={() =>
                  setAction({
                    command: 'archive_rehearsal',
                    title: 'Elegir arqueo de referencia',
                    fields: [
                      {
                        name: 'countId',
                        label: 'Arqueo de referencia',
                        type: 'select',
                        required: true,
                        options: candidateAudits.map((count) => ({
                          value: count.id,
                          label: `${date(count.at)} · ${name(count.by)}`,
                        })),
                      },
                    ],
                  })
                }
              >
                Elegir arqueo de referencia · Cambia la referencia de inventario
              </button>
            )}
          </div>
          {error && (
            <div className="form-error" role="alert">
              {error}
            </div>
          )}
          <Panel
            title="Turnos"
            action={
              <select
                aria-label="Filtrar turnos"
                value={history}
                onChange={(event) => setHistory(event.target.value)}
              >
                <option value="pending">Por revisar</option>
                <option value="recent">Recientes</option>
                {cutoff && <option value="rehearsal">Período de ensayo</option>}
              </select>
            }
          >
            <div className="table-toolbar">
              <p>{OPERATING_DAY_LABEL}</p>
              <label>
                Período{' '}
                <select value={period} onChange={(e) => setPeriod(e.target.value)}>
                  <option value="all">Todo</option>
                  <option value="day">Día</option>
                  <option value="week">Semana</option>
                  <option value="month">Mes</option>
                </select>
              </label>
              {period !== 'all' && (
                <input
                  type="date"
                  aria-label="Fecha de referencia"
                  value={day}
                  onChange={(e) => e.target.value && setDay(e.target.value)}
                />
              )}
              <label>
                Estado{' '}
                <select
                  value={status}
                  onChange={(e) => {
                    setStatus(e.target.value);
                    if (e.target.value !== 'review' && history === 'pending') setHistory('recent');
                  }}
                >
                  <option value="all">Todos</option>
                  <option value="matched">Coincidió</option>
                  <option value="difference">Con diferencia</option>
                  <option value="review">En revisión</option>
                  <option value="closed">Cerrado</option>
                </select>
              </label>
              <label>
                Conteo{' '}
                <select value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="all">Todos</option>
                  <option value="opening">Apertura</option>
                  <option value="closing">Cierre</option>
                </select>
              </label>
            </div>
            {rows.length ? (
              <div className="requests-list">
                {rows.map((row) => (
                  <article key={row.id}>
                    <div>
                      <strong>{name(row.cashierId)}</strong>
                      <small>{turnDates(row)}</small>
                      <small>{turnStatus(row)}</small>
                    </div>
                    <button className="button small secondary" onClick={() => setSelected(row.id)}>
                      Ver turno · No mueve inventario ni plata
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              <Empty title="Sin turnos en esta vista" />
            )}
          </Panel>
          {!state.settings[0].v4Enabled && (
            <MermaReport
              onTurn={(id) => {
                setKind('all');
                setSelected(id);
              }}
            />
          )}
          {!state.settings[0].v4Enabled && <InventoryComparison state={state} day={day} />}
        </>
      )}
      {shift &&
        (state.settings[0].v4Enabled && shift.closingCountId ? (
          <Modal title="Revisión del cierre" onClose={onClose ?? (() => setSelected(null))}>
            <TurnOverview shift={shift} />
            {pendingOpeningApproval && shift.cashierId !== actor.id && (
              <div className="button-row">
                <button type="button" className="button secondary" onClick={showOpeningApproval}>
                  Revisar conteo de apertura
                </button>
              </div>
            )}
            {finishOpening && shift.cashierId !== actor.id && (
              <>
                {finishOpeningNotice}
                <div className="button-row">
                  <button type="button" className="button primary" onClick={() => setAction(finishOpening)}>
                    Terminar revisión de apertura
                  </button>
                </div>
              </>
            )}
            <ShiftTransfers shift={shift} archived={archived} />
            {supplySurplusSection}
            {!archived &&
              openingReview === 'authorized' &&
              shift.openingAuthorization?.mode === 'contingency' &&
              (!shift.blindOpening?.audit || historicalContingencyCount) &&
              reviewContingencyButton}
            <V4Closing
              count={state.counts.find((c) => c.id === shift.closingCountId)!}
              initialPackageHints={
                initialPackageHint?.kind === 'closing' ? [initialPackageHint.sizeId] : undefined
              }
            />
            <ShiftExpenseCorrections shiftId={shift.id} />
          </Modal>
        ) : (
          <Modal title={`Turno de ${name(shift.cashierId)}`} onClose={onClose ?? (() => setSelected(null))}>
            <div className="detail-content turn-review">
              <ShiftAuthorization shift={shift} />
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <p>
                {turnDates(shift)} · {turnStatus(shift)}
                {archived && ' · Archivado'}
              </p>
              {filteredCounts.map((count) => (
                <div key={count.id}>
                  <CountDetails
                    count={count.auditScope ? count : reconciledCount(state, shift, count)}
                    original={count}
                  />
                  {shift.operationsReview?.countResolutions?.[count.id] && (
                    <p>Arqueo revisado · {shift.operationsReview.countResolutions[count.id].notes}</p>
                  )}
                  {!archived &&
                    count.kind === 'audit' &&
                    !count.auditScope &&
                    countHasDifferences(count) &&
                    !shift.operationsReview?.countResolutions?.[count.id] && (
                      <button
                        className="text-button"
                        onClick={() =>
                          requestAction('Cerrar diferencia de arqueo', 'resolve_count', [note], {
                            countId: count.id,
                          })
                        }
                      >
                        Cerrar diferencia de arqueo · No mueve inventario ni plata
                      </button>
                    )}
                  {!archived &&
                    !shift.closingFlow &&
                    shift.closingCountId === count.id &&
                    shift.closingReview?.status === 'pending' && (
                      <button className="text-button" onClick={() => setApprovalCount(count)}>
                        Reconfirmar cuadre · Permite proponer ajustes de inventario
                      </button>
                    )}
                  {Object.entries(
                    shift.operationsReview?.openingDifferences?.countId === count.id
                      ? shift.operationsReview.openingDifferences.items
                      : {},
                  ).map(([key, item]) => (
                    <p key={key}>
                      {count.itemLabels?.[key] ?? key} · {item.difference > 0 ? '+' : ''}
                      {item.difference} ·
                      {item.lastFullCountAt
                        ? ` Diferencia desde el último conteo completo del ${date(item.lastFullCountAt)}`
                        : ' Primer conteo completo registrado'}
                    </p>
                  ))}
                  {Object.entries(count.inventoryDifferences ?? {}).map(([article, entry]) => {
                    const compensated = compensatedInventory(state, count, article);
                    return (
                      <p key={article}>
                        {count.itemLabels?.[article] ?? article} · {entry.quantity} · Costo unitario{' '}
                        {money(entry.unitCost)}
                        {' · Venta unitaria '}
                        {money(entry.saleValue)}
                        {compensated > 0 &&
                          ` · ${compensated === Math.abs(entry.quantity) ? 'Compensado' : 'Compensado parcialmente'} (${compensated}) · Neto ${entry.quantity - Math.sign(entry.quantity) * compensated}`}
                      </p>
                    );
                  })}
                  {!archived && (!shift.closingFlow || count.kind === 'audit') && (
                    <button className="text-button" onClick={() => setReviewCount(count)}>
                      {count.auditScope
                        ? 'Ver arqueo'
                        : 'Revisar conteo · Permite proponer ajustes de inventario'}
                    </button>
                  )}
                </div>
              ))}
              {shift.closingFlow?.versions.map((version, index) => {
                const transfer = state.transfers.find((item) => item.id === version.transferId);
                return (
                  <p key={version.at + index}>
                    Versión {index + 1} · {date(version.at)}
                    {!transfer?.blindReceipt && ` · Base ${money(version.retained)}`}
                    {transfer &&
                      ` · ${state.locations.find((item) => item.id === transfer.to)?.name ?? 'Destino'} · ${transfer.status === 'in_transit' ? 'En camino' : 'Recibido'}`}
                    {transfer &&
                      !transfer.blindReceipt &&
                      ` · ${transfer.receiptCorrection ? 'En el cuadre' : 'Enviado'} ${money(transfer.amount)}`}
                    {transfer?.receivedAmount !== undefined &&
                      ` · ${transfer.receiptCorrection ? 'Recepción corregida' : 'Recibido'} ${money(transfer.receivedAmount)}`}
                    {transfer?.status === 'disputed' &&
                      ` · Diferencia ${money(transfer.receivedAmount! - transfer.amount)}`}
                    {version.notes && ` · ${version.notes}`}
                  </p>
                );
              })}
              {approvedCash !== undefined && (
                <p>Base aprobada para el siguiente turno · {money(approvedCash)}</p>
              )}
              {shift.closingFlow?.returns?.map((item) => (
                <p key={item.at}>
                  Devuelto · {date(item.at)} · {item.notes}
                </p>
              ))}
              {shift.closingFlow?.response && (
                <p>
                  Respuesta ·{' '}
                  {
                    {
                      accepted: 'Acepto',
                      disagreed: 'No estoy de acuerdo',
                      unanswered: 'Sin respuesta',
                    }[shift.closingFlow.response.outcome]
                  }{' '}
                  · {shift.closingFlow.response.notes}
                </p>
              )}
              {!archived &&
                shift.closingFlow &&
                ['pending', 'returned'].includes(shift.closingReview?.status ?? '') &&
                counted && (
                  <>
                    {awaitsPaymentChanges && <p>Resuelve los cambios de medio de pago.</p>}
                    <ClosingConfirmation key={counted.id} count={counted} blocked={awaitsPaymentChanges} />
                  </>
                )}
              {shift.closingReview?.inventoryVerification?.status === 'pending' && (
                <p>Inventario por verificar en el próximo arqueo de apertura.</p>
              )}
              {shift.closingReview?.openingChecks?.map((check) => (
                <p key={check.countId}>
                  Arqueo de apertura aprobado ·{' '}
                  {Object.entries(check.differences)
                    .map(
                      ([key, amount]) =>
                        `${counted?.itemLabels?.[key] ?? key} ${amount > 0 ? '+' : ''}${amount}`,
                    )
                    .join(' · ') || 'Sin diferencias de inventario'}
                  {check.cash ? ` · Efectivo ${money(check.cash)}` : ''}
                </p>
              ))}
              {!!explanations.length && (
                <div className="notice warning">
                  {explanations.map((text) => (
                    <p key={text}>{text}</p>
                  ))}
                </div>
              )}
              {shift.operationsReview?.resolution && (
                <p>
                  <strong>
                    {
                      {
                        shortage: 'Faltante del negocio',
                        surplus: 'Sobrante del negocio',
                        matched: 'Coincidió tras la corrección',
                      }[shift.operationsReview.resolution.outcome]
                    }
                  </strong>{' '}
                  · {shift.operationsReview.resolution.notes}
                </p>
              )}
              {shift.operationsReview?.openingResolution && (
                <p>Apertura revisada · {shift.operationsReview.openingResolution.notes}</p>
              )}
              {shift.operationsReview?.camera && (
                <p>
                  Revisar cámaras · {date(shift.operationsReview.camera.at)} ·{' '}
                  {shift.operationsReview.camera.notes}
                </p>
              )}
              <ShiftTransfers shift={shift} archived={archived} />
              {supplySurplusSection}
              <details open>
                <summary>Solicitudes y explicaciones</summary>
                {state.requests
                  .filter(
                    (request) =>
                      !request.supplySurplus &&
                      (archived || !archivedRequest(state, request)) &&
                      ((request.openingVoid &&
                        [...state.bags, ...state.packages].some(
                          (b) => b.id === request.openingVoid!.openingId && b.shiftId === shift.id,
                        )) ||
                        (request.type === 'shift_explanation' && request.referenceId === shift.id) ||
                        (request.type === 'payment_change' &&
                          orders.some((order) => order.id === request.referenceId)) ||
                        (request.type === 'difference' &&
                          counts.some((count) => count.id === request.referenceId))),
                  )
                  .map((request) => {
                    if (request.openingVoid) return <OpeningVoidReview key={request.id} request={request} />;
                    const payment = currentPayments(state.payments).find(
                      (item) => item.orderId === request.referenceId && item.amount > 0,
                    );
                    return (
                      <article key={request.id}>
                        <p>
                          <strong>
                            {request.type === 'payment_change'
                              ? `Cambio de pago · #${orderName(request.referenceId!)}`
                              : 'Explicación del turno'}
                          </strong>
                          {' · '}
                          {request.notes}
                        </p>
                        {state.counts
                          .filter((c) => c.global && c.id === request.referenceId)
                          .map((c) => (
                            <GlobalCountExpected key={c.id} countId={c.id} />
                          ))}
                        {request.response && (
                          <p>
                            {request.response.notes} · {date(request.response.at)}
                          </p>
                        )}
                        {request.resolutionNotes && <p>{request.resolutionNotes}</p>}
                        {!archived &&
                          request.type === 'difference' &&
                          !state.counts.some((c) => c.global && c.id === request.referenceId) &&
                          request.status === 'pending' && (
                            <button
                              className="button small secondary"
                              onClick={() =>
                                void run('resolve_request', {
                                  requestId: request.id,
                                  approve: true,
                                })
                              }
                            >
                              Aceptar explicación · No mueve inventario ni plata
                            </button>
                          )}
                        {canReviewPayments &&
                          request.type === 'payment_change' &&
                          request.status === 'pending' && (
                            <button
                              className="button small secondary"
                              onClick={() =>
                                requestAction(
                                  'Rechazar cambio de medio de pago',
                                  'reject_payment_change',
                                  [note],
                                  { requestId: request.id },
                                )
                              }
                            >
                              Rechazar cambio · No mueve inventario ni plata
                            </button>
                          )}
                        {canReviewPayments &&
                          request.type === 'payment_change' &&
                          request.status === 'pending' &&
                          payment && (
                            <button
                              className="button small secondary"
                              onClick={() => correctPayment(payment, request.id)}
                            >
                              Aplicar cambio · Corrige el registro de plata
                            </button>
                          )}
                      </article>
                    );
                  })}
              </details>
              <details open>
                <summary>Gastos y daños del turno</summary>
                {state.expenses
                  .filter((item) => item.shiftId === shift.id)
                  .map((item) => (
                    <div className="list-row" key={item.id}>
                      <span>
                        {item.category} · {money(item.amount)} · {stateNames[item.status]}
                        {item.notes && ` · ${item.notes}`}
                      </span>
                      <div className="button-row">
                        {item.evidenceId && <EvidenceButton id={item.evidenceId} />}
                        <ExpenseCorrectionActions expense={item} />
                        {!archived && (
                          <ExpenseApproval
                            expense={item}
                            label=" gasto"
                            onDecision={(approve) =>
                              void run('approve_expense', { expenseId: item.id, approve })
                            }
                          />
                        )}
                      </div>
                    </div>
                  ))}
                {state.requests
                  .filter(
                    (item) =>
                      item.type === 'damage' &&
                      (item.referenceId === shift.id ||
                        (!item.referenceId &&
                          !!shift.openedAt &&
                          item.at >= shift.openedAt &&
                          (!shift.closedAt || item.at <= shift.closedAt))),
                  )
                  .map((item) => (
                    <div className="list-row" key={item.id}>
                      <span>
                        Daño · {item.notes} · {stateNames[item.status]}
                      </span>
                      {!archived && item.status === 'pending' && (
                        <div className="button-row">
                          <button
                            className="button small primary"
                            onClick={() =>
                              void run('resolve_request', {
                                requestId: item.id,
                                approve: true,
                                ...(shift.closingReview?.status === 'pending'
                                  ? { reviewClosing: true, shiftId: shift.id }
                                  : {}),
                              })
                            }
                          >
                            Aprobar daño
                          </button>
                          <button
                            className="button small secondary"
                            onClick={() =>
                              void run('resolve_request', { requestId: item.id, approve: false })
                            }
                          >
                            Rechazar daño
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
              </details>
              <details open>
                <summary>Inventario y ventas del turno</summary>
                {openings.map((item) => (
                  <div className="list-row" key={item.id}>
                    <span>
                      {item.kind} · {item.article} · {date(item.openedAt)}
                    </span>
                    {!archived && shift.closingReview?.status !== 'approved' && (
                      <div className="button-row">
                        <button
                          className="button small secondary"
                          onClick={() =>
                            requestAction(
                              'Cambiar hora de apertura',
                              'correct_opening',
                              [
                                {
                                  name: 'openedAt',
                                  label: 'Fecha y hora de apertura (Colombia)',
                                  type: 'datetime-local',
                                  required: true,
                                  value: localDateTime(new Date(item.openedAt)),
                                },
                                note,
                              ],
                              { openingId: item.id },
                            )
                          }
                        >
                          Cambiar hora
                        </button>
                        <button
                          className="button small secondary"
                          onClick={() =>
                            requestAction('Quitar apertura', 'correct_opening', [note], {
                              openingId: item.id,
                              remove: true,
                            })
                          }
                        >
                          Quitar
                        </button>
                      </div>
                    )}
                  </div>
                ))}

                {orderedFlavors(state.flavors)
                  .filter(
                    (flavor) =>
                      openings.some((item) => item.kind === 'Bolsa' && item.flavorId === flavor.id) ||
                      sales?.ouncesByFlavor.has(flavor.id),
                  )
                  .map((flavor) => {
                    const bags = openings.filter(
                      (item) => item.kind === 'Bolsa' && item.flavorId === flavor.id,
                    );
                    const sold = sales?.ouncesByFlavor.get(flavor.id) ?? 0;
                    const opened = bags.reduce(
                      (sum, item) => sum + (item.kind === 'Bolsa' ? (item.ounces ?? 0) : 0),
                      0,
                    );
                    return (
                      <p key={flavor.id}>
                        {flavor.name} · {bags.length} bolsas abiertas · {digits.format(sold)} oz vendidas.
                        {bags.length >= 2 && opened > 0 && sold < opened / 2 && (
                          <strong> Conviene pedir un arqueo de este sabor.</strong>
                        )}
                      </p>
                    );
                  })}
                {state.sizes
                  .filter(
                    (size) =>
                      openings.some((item) => item.kind === 'Paquete' && item.sizeId === size.id) ||
                      sales?.cupsBySize.has(size.id),
                  )
                  .map((size) => (
                    <p key={size.id}>
                      {size.name} ·{' '}
                      {openings.filter((item) => item.kind === 'Paquete' && item.sizeId === size.id).length}{' '}
                      paquetes abiertos · {sales?.cupsBySize.get(size.id) ?? 0} vasos vendidos.
                    </p>
                  ))}
              </details>
              {!archived && (
                <div className="button-row">
                  {shift.blindOpening?.scheduledAuditReviewId && (
                    <p className="notice info">Revisa el arqueo de apertura en Revisiones → Inventario.</p>
                  )}
                  {!shift.blindOpening?.scheduledAuditReviewId &&
                    ['review', 'authorized'].includes(openingReview ?? '') && (
                      <>
                        {priorCount && (
                          <div className="notice info">
                            <strong>Informativo: cierre anterior</strong>
                            <p>
                              {Object.entries(priorCount.differences ?? {})
                                .filter(([key, amount]) => !isLegacyCoolerArticle(key) && amount !== 0)
                                .map(
                                  ([key, amount]) =>
                                    `${priorCount.itemLabels?.[key] ?? key} ${amount > 0 ? '+' : ''}${amount}`,
                                )
                                .join(' · ') || 'Inventario sin diferencias'}
                            </p>
                            {!!priorCount.difference && <p>Efectivo · {money(priorCount.difference)}</p>}
                          </div>
                        )}
                        {pendingOpeningApproval && (
                          <button type="button" className="button primary" onClick={showOpeningApproval}>
                            Aprobar apertura y ajustar inventario
                          </button>
                        )}
                        {finishOpening && (
                          <>
                            {finishOpeningNotice}
                            <button
                              type="button"
                              className="button primary"
                              onClick={() => setAction(finishOpening)}
                            >
                              Terminar revisión de apertura
                            </button>
                          </>
                        )}
                        {shift.openingAuthorization?.mode === 'contingency' &&
                          (!shift.blindOpening?.audit || historicalContingencyCount) &&
                          reviewContingencyButton}
                        {/* `.button` usa display:inline-flex y le gana al atributo hidden:
                            los botones que no aplican no se dibujan. */}
                        {openingReview !== 'authorized' && !finishOpening && (
                          <button
                            className="button secondary"
                            onClick={() =>
                              setAction({
                                title: 'Autorizar apertura',
                                command: 'review_blind_opening',
                                payload: { shiftId: shift.id, action: 'authorize' },
                                fields: [note],
                              })
                            }
                          >
                            Autorizar apertura
                          </button>
                        )}
                        {shift.status === 'open' && (
                          <button
                            className="button secondary"
                            disabled={!!shift.reconcileClosingId}
                            onClick={() =>
                              setAction({
                                title:
                                  openingReview === 'authorized'
                                    ? 'Pedir arqueo durante el turno'
                                    : 'Pedir arqueo antes de vender',
                                command: 'review_blind_opening',
                                fields: [
                                  { name: 'all', label: 'Arqueo completo', type: 'checkbox' },
                                  ...fieldsForAudit(),
                                ],
                                payload: { shiftId: shift.id, action: 'request_audit' },
                              })
                            }
                          >
                            Pedir arqueo de apertura · No mueve inventario ni plata
                          </button>
                        )}
                      </>
                    )}
                  {legacyOpeningNeedsReview(state, shift) && (
                    <button
                      className="button secondary"
                      onClick={() => requestAction('Cerrar revisión de apertura', 'resolve_opening', [note])}
                    >
                      Cerrar revisión de apertura · No mueve inventario ni plata
                    </button>
                  )}
                  <button
                    className="button secondary"
                    onClick={() => requestAction('Pedir explicación', 'ask_explanation', [note])}
                  >
                    Pedir explicación · No mueve inventario ni plata
                  </button>
                  <button
                    className="button secondary"
                    onClick={() =>
                      requestAction('Marcar para revisar cámaras', 'camera', [
                        {
                          name: 'cameraAt',
                          label: 'Fecha y hora (Colombia)',
                          type: 'datetime-local',
                          required: true,
                        },
                        note,
                      ])
                    }
                  >
                    Revisar cámaras · No mueve inventario ni plata
                  </button>
                  <button
                    className="button secondary"
                    onClick={() =>
                      setAction({
                        title: 'Pedir arqueo para el siguiente turno',
                        command: 'start_audit',
                        fields: [],
                        payload: { when: 'next_opening', mode: 'full' },
                      })
                    }
                  >
                    Pedir arqueo para el siguiente turno · No mueve inventario ni plata
                  </button>
                  <button className="button secondary" onClick={() => correction('open_bag')}>
                    Agregar bolsa abierta
                  </button>
                  <button className="button secondary" onClick={() => correction('open_package')}>
                    Agregar paquete abierto
                  </button>
                  {canReviewPayments &&
                    currentPayments(state.payments).some(
                      (item) => item.shiftId === shift.id && item.amount > 0,
                    ) && (
                      <button
                        className="button secondary"
                        onClick={() =>
                          requestAction('Corregir medio de pago', 'correct_payment', [
                            {
                              name: 'paymentId',
                              label: 'Pago',
                              type: 'select',
                              required: true,
                              options: currentPayments(state.payments)
                                .filter((item) => item.shiftId === shift.id && item.amount > 0)
                                .map((item) => ({
                                  value: item.id,
                                  label: `#${orderName(item.orderId)} · ${money(item.amount)} · ${paymentMethod(item) === 'cash' ? 'Efectivo' : 'Transferencia'}`,
                                })),
                            },
                            {
                              name: 'method',
                              label: 'Medio correcto',
                              type: 'select',
                              required: true,
                              options: [
                                { value: 'cash', label: 'Efectivo' },
                                ...locations.map((item) => ({
                                  value: `transfer:${item.id}`,
                                  label: item.name,
                                })),
                              ],
                            },
                            note,
                          ])
                        }
                      >
                        Corregir medio de pago · Corrige el registro de plata
                      </button>
                    )}
                  {!shift.closingFlow && shift.status === 'closed' && closingNeedsReview(state, shift) && (
                    <button
                      className="button primary"
                      onClick={() =>
                        requestAction('Cerrar diferencia', 'resolve', [
                          {
                            name: 'outcome',
                            label: 'Resultado',
                            type: 'select',
                            required: true,
                            options: [
                              { value: 'shortage', label: 'Faltante del negocio' },
                              { value: 'surplus', label: 'Sobrante del negocio' },
                              { value: 'matched', label: 'Coincidió tras la corrección' },
                            ],
                          },
                          note,
                        ])
                      }
                    >
                      Cerrar diferencia · No mueve inventario ni plata
                    </button>
                  )}
                </div>
              )}
            </div>
          </Modal>
        ))}
      {approvalCount && (
        <ClosingApprovalDialog count={approvalCount} onClose={() => setApprovalCount(null)} />
      )}
      {reviewCount && <CountReviewDialog count={reviewCount} onClose={() => setReviewCount(null)} />}
      {action && (
        <Modal title={action.title} onClose={() => setAction(null)}>
          <FieldsForm
            key={action.title}
            fields={action.fields.filter(
              (field) =>
                !field.name.startsWith('reconcile:') || openingResolution.resolution !== 'count_error',
            )}
            onCancel={() => setAction(null)}
            onValuesChange={setOpeningResolution}
            onSubmit={async (values) => {
              if (action.command === 'review_blind_opening' && values.resolution !== 'count_error')
                values.reconcileTo = Object.fromEntries(
                  Object.entries(values)
                    .filter(([k, v]) => k.startsWith('reconcile:') && v)
                    .map(([k, v]) => [k.slice(10), v]),
                );
              const payload = { ...action.payload, ...values };
              if (action.command === 'review_blind_opening' && selectedOpeningHints.length)
                payload.openPackageHints = selectedOpeningHints;
              if (typeof payload.method === 'string' && payload.method.startsWith('transfer:')) {
                payload.accountId = payload.method.slice('transfer:'.length);
                payload.method = 'transfer';
              }
              for (const key of ['openedAt', 'cameraAt'])
                if (typeof payload[key] === 'string') {
                  if (payload[key]) payload[key] = `${payload[key]}:00-05:00`;
                  else delete payload[key];
                }
              const result = await app.run(action.command, payload, { onlineOnly: true });
              app.toast(result.message);
              setAction(null);
            }}
          >
            {action.payload?.action === 'request_audit' && openingReview === 'authorized' && (
              <p>
                El arqueo compara lo contado con los movimientos registrados hasta el momento del conteo. La
                caja puede seguir vendiendo y debe presentar el arqueo antes del cierre.
              </p>
            )}
            {action.payload?.action === 'review_contingency' && historicalContingencyCount && (
              <>
                <p>
                  Se usará el conteo del cierre del{' '}
                  {date(historicalContingencyCount.cutoffAt ?? historicalContingencyCount.at)}.
                </p>
                <CountDetails count={historicalContingencyCount} original={historicalContingencyCount} />
              </>
            )}
            {action.payload?.action === 'approve_count' &&
              openingCount &&
              priorShift &&
              (openingResolution.resolution === 'previous_shortage' || selectedOpeningHints.length > 0) && (
                <div>
                  <strong>Qué pasa al aprobar</strong>
                  {Object.entries(openingCount.items).flatMap(([article, counted]) => {
                    const hint = openingHints.find(
                      (item) =>
                        selectedOpeningHints.includes(item.sizeId) &&
                        (article === 'cup:' + item.sizeId || article === 'package:' + item.sizeId),
                    );
                    if (
                      openingResolution.resolution !== 'previous_shortage' &&
                      !(hint && article.startsWith('cup:'))
                    )
                      return [];
                    if (
                      openingResolution[article] == null &&
                      approvedInventoryUpdatesSince(state, openingCount).has(article)
                    )
                      return [];
                    const expected =
                      openingCountWithPackages(state, shift!, openingCount).expectedItems?.[article] ?? 0;
                    const opening = hint
                      ? hint.packages * (article.startsWith('cup:') ? state.settings[0].cupPackageUnits : -1)
                      : 0;
                    const amount = Math.max(
                      0,
                      expected + opening - Number(openingResolution[article] ?? counted),
                    );
                    const crossed = Math.min(amount, recognizedTurnLoss(state, priorShift.id, article));
                    const label =
                      openingCount.itemLabels?.[article] ??
                      articles(state).find((item) => item.id === article)?.name ??
                      'Artículo archivado';
                    const prior = state.counts.find(
                      (item) => item.id === (priorShift.closingReview?.countId ?? priorShift.closingCountId),
                    );
                    const cutoff = priorShift.closedAt ?? openingCount.at;
                    const loss = servedCupLoss(
                      state,
                      prior ?? openingCount,
                      article,
                      amount - crossed,
                      cutoff,
                    );
                    const deductions = loss
                      ? unmeasuredServedComponents(state, openingCount, loss.components, cutoff)
                      : {};
                    return [
                      ...(crossed
                        ? [
                            <p key={article + ':cross'}>
                              Se cruza con la pérdida del cierre del {date(priorShift.closedAt)} · {label} ·{' '}
                              {crossed}
                            </p>,
                          ]
                        : []),
                      ...(amount > crossed
                        ? [
                            <p key={article + ':new'}>
                              Crea la pérdida de {amount - crossed} · {label} · Turno del{' '}
                              {date(priorShift.closedAt)}
                              {loss && (
                                <>
                                  {' '}
                                  · {loss.saleBasis} · {money(loss.saleValue * (amount - crossed))} · Costo{' '}
                                  {money(loss.unitCost * (amount - crossed))}
                                </>
                              )}
                            </p>,
                            ...Object.entries(loss?.components ?? {}).map(([id, n]) => (
                              <p key={article + ':' + id}>
                                {articles(state).find((item) => item.id === id)?.name ?? 'Artículo archivado'}{' '}
                                ·
                                {deductions[id]
                                  ? ` Se descuentan ${n.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`
                                  : ' Ya contado'}
                              </p>
                            )),
                          ]
                        : []),
                    ];
                  })}
                </div>
              )}
            {action.payload?.action === 'approve_count' &&
              app.data!.actor.role === 'admin' &&
              openingHints.map((hint) => (
                <div className="notice info" key={hint.sizeId}>
                  <span>{hint.label}</span>
                  <button
                    type="button"
                    className="text-button"
                    aria-pressed={selectedOpeningHints.includes(hint.sizeId)}
                    onClick={() =>
                      setSelectedOpeningHints((selected) =>
                        selected.includes(hint.sizeId)
                          ? selected.filter((id) => id !== hint.sizeId)
                          : [...selected, hint.sizeId],
                      )
                    }
                  >
                    {selectedOpeningHints.includes(hint.sizeId) ? 'Quitar apertura' : 'Agregar apertura'}
                  </button>
                  {selectedOpeningHints.includes(hint.sizeId) && (
                    <small>
                      En el turno anterior · diferencia de vasos {hint.residualCups > 0 ? '+' : ''}
                      {hint.residualCups}
                    </small>
                  )}
                </div>
              ))}
          </FieldsForm>
        </Modal>
      )}
    </div>
  );
}

function turnDates(shift: Shift) {
  return [
    shift.openedAt ? 'Abrió ' + date(shift.openedAt) : 'Solicitado ' + date(shift.requestedAt),
    shift.closedAt ? 'Cerró ' + date(shift.closedAt) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

function turnStatus(shift: Shift) {
  if (hasPosteriorClosingReview(shift)) return 'Con revisión posterior';
  if (shift.closingReview?.automatic)
    return shift.blindOpening?.status === 'authorized'
      ? 'Cierre automático · Apertura con diferencia en revisión'
      : 'Cierre automático';
  if (shift.closingReview?.status === 'pending' || shift.closingReview?.status === 'returned')
    return 'Cierre por aprobar';
  if (shift.status === 'open') return 'Abierto';
  return stateNames[shift.status] ?? 'Por revisar';
}

function TurnOverview({ shift }: { shift: Shift }) {
  const { state, profiles } = useApp().data!;
  const name = (id: string) => profiles.find((person) => person.id === id)?.name ?? 'Usuario registrado';
  const openingCount = state.counts.find((item) => item.id === shift.openingCountId);
  const openingReview = shift.blindOpening?.review;
  const orders = state.orders.filter((item) => item.shiftId === shift.id);
  const payments = currentPayments(state.payments).filter((item) => item.shiftId === shift.id);
  const expenses = state.expenses.filter((item) => item.shiftId === shift.id);
  const transfers = state.transfers.filter(
    (item) => item.shiftId === shift.id || item.executionShiftId === shift.id,
  );
  const openings = inventoryOpenings(state, shift);
  const losses = state.requests.filter((item) => item.merma?.shiftId === shift.id && !item.merma.superseded);
  const articleNames = new Map(articles(state).map((item) => [item.id, item.name]));
  const lossStatus = {
    open: 'Abierta',
    partial: 'Recuperada en parte',
    reconciled: 'Conciliada',
    lost: 'Cerrada como pérdida',
  };

  return (
    <div className="page-stack">
      <p>
        {name(shift.cashierId)} · {turnDates(shift)} · {turnStatus(shift)}
      </p>
      <details>
        <summary>Apertura y autorizaciones</summary>
        {openingReview ? (
          <p>
            Autorizó {name(openingReview.by)} · {date(openingReview.at)}
            {openingReview.notes && ' · ' + openingReview.notes}
          </p>
        ) : shift.authorizedBy ? (
          <p>Autorizó {name(shift.authorizedBy)}</p>
        ) : null}
        {shift.closingReview?.by && (
          <p>
            Aprobó el cierre {name(shift.closingReview.by)}
            {shift.closingReview.at && ' · ' + date(shift.closingReview.at)}
            {shift.closingReview.notes && ' · ' + shift.closingReview.notes}
          </p>
        )}
        {openingCount && <CountDetails count={openingCount} original={openingCount} />}
      </details>
      <details>
        <summary>Ventas y movimientos de plata</summary>
        <ul>
          {orders.map((item) => (
            <li key={item.id}>
              Pedido {item.number} · {money(item.total)} · {stateNames[item.status] ?? 'Registrado'}
            </li>
          ))}
          {payments.map((item) => (
            <li key={item.id}>
              {item.amount < 0 ? 'Devolución' : 'Cobro'} · {money(item.amount)} ·{' '}
              {paymentMethod(item) === 'cash' ? 'Efectivo' : 'Transferencia'}
            </li>
          ))}
          {expenses.map((item) => (
            <li key={item.id}>
              {item.category} · {money(item.amount)} · {stateNames[item.status]}
            </li>
          ))}
          {transfers.map((item) => (
            <li key={item.id}>
              Movimiento de dinero · {money(item.amount)} · {stateNames[item.status]}
            </li>
          ))}
        </ul>
        {!orders.length && !payments.length && !expenses.length && !transfers.length && (
          <p>Sin movimientos registrados.</p>
        )}
      </details>
      <details>
        <summary>Aperturas de paquetes y bolsas</summary>
        {openings.length ? (
          <ul>
            {openings.map((item) => (
              <li key={item.id}>
                {item.article} · {date(item.openedAt)} · {item.voidedAt ? 'Anulada' : 'Registrada'}
              </li>
            ))}
          </ul>
        ) : (
          <p>Sin aperturas registradas.</p>
        )}
      </details>
      <details>
        <summary>Correcciones y pérdidas</summary>
        {!shift.v4Reviews?.length && !losses.length && <p>Sin correcciones o pérdidas registradas.</p>}
        <ul>
          {shift.v4Reviews?.map((item) => (
            <li key={item.id}>
              {item.posterior ? 'Revisión posterior' : 'Corrección de cierre'} · {stateNames[item.status]} ·{' '}
              {date(item.at)} · {item.notes}
            </li>
          ))}
          {losses.map((item) => (
            <li key={item.id}>
              {articleNames.get(item.merma!.article) ?? item.merma!.type} · {item.merma!.quantity} ·{' '}
              {lossStatus[item.merma!.state]}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function CountDetails({ count, original }: { count: Count; original: Count }) {
  const rows = Object.entries(count.items)
    .filter(([key]) => !isLegacyCoolerArticle(key))
    .map(([key, value]) => ({
      key,
      label: count.itemLabels?.[key] ?? key,
      counted: digits.format(value),
      expected: digits.format(count.expectedItems?.[key] ?? 0),
      delta: digits.format(count.differences?.[key] ?? 0),
      original: digits.format(original.differences?.[key] ?? 0),
    }));
  for (const key of Object.keys(count.paymentDifferences ?? {})) {
    const counted = count.payments?.[key];
    const expected = count.expectedPayments?.[key];
    rows.push({
      key,
      label: count.paymentLabels?.[key] ?? key,
      counted: counted === undefined ? '—' : money(counted),
      expected: expected === undefined ? '—' : money(expected),
      delta: money(count.paymentDifferences![key]),
      original: money(original.paymentDifferences?.[key] ?? 0),
    });
  }
  if (count.cash !== undefined)
    rows.unshift({
      key: 'cash',
      label: 'Efectivo',
      counted: money(count.cash),
      expected: money(count.expectedCash ?? 0),
      delta: money(count.difference ?? 0),
      original: money(original.difference ?? 0),
    });
  return (
    <details open>
      <summary>
        {{ opening: 'Apertura', closing: 'Cierre', audit: 'Arqueo', receipt: 'Recepción' }[count.kind]}
        {count.revisesId
          ? count.inventoryDifferences || count.paymentDifferences
            ? ' · Revisión'
            : ' · Corrección'
          : count.blindAttempt && ` · Conteo ${count.blindAttempt}`}{' '}
        · {date(count.at)}
      </summary>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Concepto</th>
              <th>Contado</th>
              <th>Esperado</th>
              <th>Diferencia</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                <td>{row.counted}</td>
                <td>{row.expected}</td>
                <td>
                  {row.delta}
                  {row.delta !== row.original && <small> Inicial {row.original}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
