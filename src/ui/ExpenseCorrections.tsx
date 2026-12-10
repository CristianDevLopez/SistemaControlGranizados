import { useState } from 'react';
import { PurchaseAdjustmentHistory } from './PurchaseAdjustmentHistory.tsx';
import { createPortal } from 'react-dom';
import {
  canEditPurchaseItems,
  expenseCorrectionCanApprove,
  expenseCorrectionLabels,
  expenseCountEffects,
  expenseMoneyEffects,
  expenseStockChanges,
  canChooseExpenseInventoryTiming,
  negativePurchaseBalances,
  purchaseAdjustmentCompensations,
  purchaseLineAmount,
  hasExpenseInventoryChange,
  isExpenseCorrection,
  planExpenseCorrection,
  purchaseForExpense,
  type ExpenseCorrectionAction,
  type ExpenseInventoryTiming,
} from '../domain/expense-correction.ts';
import { articles } from '../domain/engine.ts';
import { isPayrollCategory, payrollRate } from '../domain/payroll.ts';
import { expenseCategories } from '../domain/v4-catalog.ts';
import type { Expense, Request, Shipment, ShipmentLine, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { parseMoney } from '../lib/money.ts';
import {
  date,
  FieldsForm,
  localDateTime,
  Modal,
  money,
  MoneyInput,
  stateNames,
  utc,
  type Field,
} from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { PurchaseForm, purchaseCategoryField, purchaseInventoryText } from './PurchaseForm.tsx';
import { remainingMerchandise } from './Merchandise.tsx';

type Target = { expense?: Expense; shipment?: Shipment };

type Snapshot = {
  expense?: Expense;
  purchase?: Shipment;
  inventory?: Record<string, number>;
};

function readSnapshot(value: unknown) {
  return (value ?? {}) as Snapshot;
}

function shipmentNames(state: State, ids: string[]) {
  return ids
    .map((id) => {
      const row = state.shipments.find((shipment) => shipment.id === id);
      return row ? row.supplier + ' · ' + date(row.at) : id.slice(0, 8);
    })
    .join(' / ');
}

export function ExpenseSplitDetails({ expense }: { expense?: Expense }) {
  const { state } = useApp().data!;
  return expense?.splits?.map((part) => (
    <small key={part.classification.name}>
      {part.classification.name} · {money(part.amount)}
      {part.notes && ' · ' + part.notes}
      {!!part.shipmentIds?.length && ' · ' + shipmentNames(state, part.shipmentIds)}
    </small>
  ));
}

function SnapshotDetails({ title, value }: { title: string; value: Snapshot }) {
  const { state, profiles } = useApp().data!;
  const { expense, purchase } = value;
  const item = expense ?? purchase;
  if (!item) return <p>{title} · Sin registro</p>;
  const names = new Map(articles(state).map((row) => [row.id, row.name]));
  const payer =
    expense?.payment?.status === 'unpaid'
      ? 'Por pagar'
      : expense?.source === 'cash'
        ? 'Caja del turno · ' + date(state.shifts.find((shift) => shift.id === expense.shiftId)?.openedAt)
        : expense?.source === 'treasury'
          ? (state.locations.find((account) => account.id === expense.locationId)?.name ?? 'Cuenta')
          : expense?.source === 'personal'
            ? 'Bolsillo de administrador'
            : 'Pago sin registrar';
  const amount = expense?.amount ?? purchase!.items.reduce((sum, line) => sum + purchaseLineAmount(line), 0);
  return (
    <div>
      <strong>{title}</strong>
      <p>
        {purchase?.status !== 'voided' && purchase ? 'Compra' : expense ? 'Gasto' : 'Compra'} ·{' '}
        {expense?.category ?? 'Mercancía e insumos'} · {money(amount)}
      </p>
      <p>
        {item.supplier} · {date(item.at)} · {payer} · {stateNames[item.status]}
      </p>
      {item.notes && <p>{item.notes}</p>}
      {expense?.payroll?.days
        .filter((day) => day.worked)
        .map((day) => (
          <p key={day.date}>
            {day.date} · {money(day.amount)}
            {day.note && ' · ' + day.note}
          </p>
        ))}
      <ExpenseSplitDetails expense={expense} />
      {!expense?.splits?.length && !!expense?.shipmentIds?.length && (
        <small>Envíos · {shipmentNames(state, expense.shipmentIds)}</small>
      )}
      <p>
        Registró {profiles.find((row) => row.id === item.by)?.name ?? item.by}
        {expense?.approvedBy &&
          ' · Aprobó ' + (profiles.find((row) => row.id === expense.approvedBy)?.name ?? expense.approvedBy)}
      </p>
      {item.evidenceId && <EvidenceButton id={item.evidenceId} />}
      {purchase?.items.map((line) => (
        <p key={line.article}>
          {names.get(line.article) ?? line.article} · {line.quantity} · {money(purchaseLineAmount(line))}
        </p>
      ))}
      {Object.entries(value.inventory ?? {})
        .filter(([, delta]) => Math.abs(delta) >= 1e-7)
        .map(([article, delta]) => (
          <p key={article}>
            {names.get(article) ?? article} · Inventario {delta > 0 ? '+' : ''}
            {delta}
          </p>
        ))}
    </div>
  );
}

function PreviewDetails({
  plan,
  timing = 'original',
}: {
  plan: ReturnType<typeof planExpenseCorrection>;
  timing?: ExpenseInventoryTiming;
}) {
  const { state } = useApp().data!;
  const now = new Date().toISOString();
  const moves = expenseStockChanges(plan, timing, now);
  const outgoing = moves
    .filter((row) => row.quantity < 0)
    .map((row) => ({ ...row, quantity: -row.quantity }));
  const waiting =
    plan.nextPurchase && ['in_transit', 'partial'].includes(plan.nextPurchase.status)
      ? remainingMerchandise(state, plan.nextPurchase)
      : [];
  return (
    <>
      <strong>Qué pasa al aprobar</strong>
      <SnapshotDetails title="Antes" value={readSnapshot(plan.before)} />
      <SnapshotDetails title="Después" value={readSnapshot(plan.after)} />
      {!!plan.incoming.length && (
        <p className="notice">
          <strong>Entran al inventario</strong> · {purchaseInventoryText(state, plan.incoming)}
        </p>
      )}
      {outgoing.length > 0 && <p>Salen del inventario · {purchaseInventoryText(state, outgoing)}</p>}
      {waiting.length > 0 && <p>Todavía no ha llegado · {purchaseInventoryText(state, waiting)}</p>}
      {plan.receptionDates.length > 1 &&
        moves
          .filter((row) => row.quantity > 0)
          .map((row) => (
            <p key={row.article + row.at}>
              {date(row.at)} · {purchaseInventoryText(state, [row])}
            </p>
          ))}
      {negativePurchaseBalances(state, plan, timing, now).map((row) => (
        <p className="notice warning" key={row.article}>
          {articles(state).find((item) => item.id === row.article)?.name ?? row.article} queda en{' '}
          {row.balance} desde {date(row.at)}.
        </p>
      ))}
      <p>Mes contable {plan.businessDate.slice(0, 7)}</p>
      {expenseMoneyEffects(state, plan).map((effect) => (
        <p key={effect.id}>
          {effect.label} · {money(effect.before)} → {money(effect.after)}
        </p>
      ))}
    </>
  );
}

function CorrectionHistory({ request }: { request: Request }) {
  const change = request.change!;
  const { profiles, state } = useApp().data!;
  const before = readSnapshot(change.before);
  const after = readSnapshot(change.after);
  const converting = change.expenseCorrection?.operation === 'to_purchase';
  return (
    <article className="request-card">
      <h3>
        {change.label} · {stateNames[request.status]}
      </h3>
      <p>Motivo · {change.expenseCorrection?.reason}</p>
      <p>
        Solicitó {change.proposedBy.name} · {date(change.proposedBy.at)}
      </p>
      {change.votes.map((vote) => (
        <p key={vote.by}>
          Aprobó {vote.name} · {date(vote.at)}
        </p>
      ))}
      {request.status === 'rejected' && request.reviewedBy && (
        <p>
          Cerró la propuesta{' '}
          {profiles.find((row) => row.id === request.reviewedBy)?.name ?? request.reviewedBy}
          {' · '}
          {date(request.reviewedAt)}
        </p>
      )}
      {change.expenseCorrection?.stockAt && (
        <p>Fecha del ajuste de inventario · {date(change.expenseCorrection.stockAt)}</p>
      )}
      <PurchaseAdjustmentHistory
        state={state}
        movements={state.stock.filter((row) => change.expenseCorrection?.compensationIds?.includes(row.id))}
      />
      <div className="form-grid">
        <SnapshotDetails title={converting ? 'Gasto registrado' : 'Antes'} value={before} />
        <div>
          {converting && after.purchase && (
            <p className="notice">
              <strong>Entran al inventario</strong> · {purchaseInventoryText(state, after.purchase.items)}
            </p>
          )}
          <SnapshotDetails title={converting ? 'Compra propuesta' : 'Después'} value={after} />
        </div>
      </div>
    </article>
  );
}

export function ExpenseCorrectionReview({ request }: { request: Request }) {
  const app = useApp();
  const { actor, state } = app.data!;
  const [timing, setTiming] = useState<ExpenseInventoryTiming>('original');
  const [undoAdjustment, setUndoAdjustment] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  let plan: ReturnType<typeof planExpenseCorrection> | undefined;
  let stale = '';
  if (request.status === 'pending') {
    try {
      plan = planExpenseCorrection(state, request.change!.command.payload, new Date().toISOString());
    } catch (cause) {
      stale = (cause as Error).message;
    }
  }
  const counts = plan ? expenseCountEffects(state, plan, timing, undoAdjustment) : [];
  const countGroups = Map.groupBy(counts, (row) => row.countId);
  const adjustments = plan ? purchaseAdjustmentCompensations(state, expenseStockChanges(plan, timing)) : [];
  const own = request.by === actor.id;
  const voted = request.change!.votes.some((vote) => vote.by === actor.id);
  const canApprove = plan && !own && !voted && expenseCorrectionCanApprove(state, actor.id, plan);
  const resolve = async (approve: boolean) => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run('resolve_change', {
        requestId: request.id,
        approve,
        inventoryTiming: timing,
        expenseCountEffects: counts,
        undoAdjustment,
      });
      app.toast(result.message);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const names = new Map(articles(state).map((row) => [row.id, row.name]));
  return (
    <div className="fields-form">
      <CorrectionHistory request={request} />
      {request.status === 'pending' && (
        <>
          {plan && (
            <div>
              <PreviewDetails plan={plan} timing={timing} />
            </div>
          )}
          {plan && hasExpenseInventoryChange(plan) && (
            <>
              {plan.action === 'edit' && <p>Los artículos anteriores salen en las fechas en que entraron.</p>}
              {plan.preserveReceptionDates && <p>La mercancía corregida conserva las fechas de recepción.</p>}
              {canChooseExpenseInventoryTiming(plan) && (
                <label className="field">
                  {plan.incoming.length ? '¿Cuándo entra al inventario?' : '¿Cuándo sale del inventario?'}
                  <select
                    value={timing}
                    onChange={(event) => setTiming(event.target.value as ExpenseInventoryTiming)}
                  >
                    <option value="original">
                      {plan.incoming.length
                        ? 'En la fecha original · ' + date(plan.inventoryOriginalAt)
                        : 'En la fecha en que entró'}
                    </option>
                    <option value="approval">En el momento de aprobar</option>
                  </select>
                </label>
              )}
              {adjustments.length > 0 && (
                <label>
                  <input
                    type="checkbox"
                    checked={undoAdjustment}
                    onChange={(event) => setUndoAdjustment(event.target.checked)}
                  />
                  Deshacer ese ajuste
                </label>
              )}
              {counts.length ? (
                <div>
                  <strong>Diferencias en conteos posteriores</strong>
                  {[...countGroups].map(([id, rows]) => (
                    <p key={id}>
                      {
                        { opening: 'Apertura', closing: 'Cierre', audit: 'Arqueo', receipt: 'Recepción' }[
                          rows[0].kind
                        ]
                      }
                      {' · '}
                      {date(rows[0].at)}
                      {rows.map(
                        (row) => ` · ${names.get(row.article) ?? row.article} ${row.before} → ${row.after}`,
                      )}
                    </p>
                  ))}
                </div>
              ) : (
                <p>No cambian las diferencias de los conteos ya registrados.</p>
              )}
            </>
          )}
          {own && <p>Otro administrador debe aprobar tu corrección.</p>}
          {!own && plan && !expenseCorrectionCanApprove(state, actor.id, plan) && (
            <p>El administrador que custodia el pago no puede aprobar esta corrección.</p>
          )}
          {stale && <p className="notice warning">{stale}</p>}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="button-row">
            {canApprove && (
              <button
                className="button primary small"
                disabled={!app.online || busy}
                onClick={() => void resolve(true)}
              >
                Aprobar
              </button>
            )}
            <button
              className="button secondary small"
              disabled={!app.online || busy}
              onClick={() => void resolve(false)}
            >
              {own ? 'Retirar propuesta' : 'Rechazar'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function categoryField(state: State, purchase: boolean, value?: string): Field {
  const categories = expenseCategories(state).filter(
    (row) =>
      row.active !== false &&
      (row.group === 'Mercancía e insumos') === purchase &&
      (!isPayrollCategory(row.name) || row.name === value),
  );
  return {
    name: 'category',
    label: 'Categoría',
    type: 'select',
    required: true,
    value,
    options: categories.map((row) => ({ value: row.name, label: row.name })),
  };
}

function CorrectionDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  const app = useApp();
  const { state } = app.data!;
  const { expense, shipment } = target;
  const original = expense ?? shipment!;
  const isPurchase = !!shipment;
  const [operation, setOperation] = useState<ExpenseCorrectionAction>('edit');
  const [source, setSource] = useState(expense?.source ?? 'cash');
  const [lineCount, setLineCount] = useState(1);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [preview, setPreview] = useState<Record<string, unknown>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fields: Field[] = [];
  const editItems = operation === 'edit' && shipment && canEditPurchaseItems(state, shipment);
  const options: ExpenseCorrectionAction[] = ['edit', 'void'];
  const split = expense?.splits;
  if (expense && !isPurchase) options.push('split');
  if (split?.length) options.push('undo_split');
  else if (expense) options.push(isPurchase ? 'to_expense' : 'to_purchase');
  if (operation === 'edit') {
    fields.push(
      { name: 'supplier', label: 'Proveedor', required: true, value: original.supplier },
      {
        name: 'at',
        label: 'Fecha y hora de Colombia',
        type: 'datetime-local',
        required: true,
        value: localDateTime(new Date(original.at)),
      },
    );
    if (expense) {
      const category = categoryField(state, isPurchase, expense.category);
      if (!category.options!.some((item) => item.value === expense.category)) {
        category.options!.unshift({ value: expense.category, label: expense.category });
      }
      if (!split?.length)
        fields.push(
          {
            name: 'amount',
            label: 'Monto pagado',
            type: 'money',
            required: true,
            min: 1,
            value: expense.amount,
          },
          category,
        );
      if (!expense.payment)
        fields.push({
          name: 'source',
          label: 'Pagado con',
          type: 'select',
          required: true,
          value: expense.source,
          options: [
            { value: 'cash', label: 'Caja del turno' },
            { value: 'treasury', label: 'Cuenta o caja administrativa' },
            { value: 'personal', label: 'Bolsillo de administrador' },
          ],
        });
      if (!expense.payment && source === 'cash')
        fields.push({
          name: 'shiftId',
          label: 'Turno',
          type: 'select',
          required: true,
          value: expense.shiftId,
          options: state.shifts
            .filter((shift) => shift.openedAt)
            .toReversed()
            .map((shift) => ({
              value: shift.id,
              label: date(shift.openedAt) + ' · ' + stateNames[shift.status],
            })),
        });
      if (!expense.payment && source === 'treasury')
        fields.push({
          name: 'locationId',
          label: 'Cuenta que pagó',
          type: 'select',
          required: true,
          value: expense.locationId,
          options: state.locations
            .filter((account) => account.active || account.id === expense.locationId)
            .map((account) => ({ value: account.id, label: account.name })),
        });
    }
    fields.push(
      { name: 'notes', label: 'Detalle del registro', type: 'textarea', value: original.notes },
      { name: 'evidenceId', label: 'Foto nueva', type: 'photo' },
    );
    if (original.evidenceId)
      fields.push({ name: 'removePhoto', label: 'Quitar foto actual', type: 'checkbox' });
  }
  if (operation === 'split') {
    for (let i = 0; i < lineCount; i++) {
      fields.push(
        {
          ...categoryField(state, false, split?.[i]?.classification.name),
          name: 'category' + i,
          label: 'Categoría ' + (i + 1),
        },
        {
          name: 'amount' + i,
          label: 'Importe ' + (i + 1),
          type: 'money',
          required: true,
          min: 1,
          value: split?.[i]?.amount,
        },
        { name: 'partNotes' + i, label: 'Detalle ' + (i + 1) + ' (opcional)', value: split?.[i]?.notes },
      );
    }
  }
  if (operation === 'to_purchase') fields.push(purchaseCategoryField(state));
  if (operation === 'to_expense') fields.push(categoryField(state, false));
  fields.push({ name: 'reason', label: 'Motivo de la corrección', type: 'textarea', required: true });
  const valueToPreview = async (input: Record<string, unknown>, items?: ShipmentLine[]) => {
    const payload: Record<string, unknown> = {
      action: 'correct_expense',
      operation,
      version: original.correctionVersion ?? 0,
      expenseId: expense?.id,
      shipmentId: expense ? undefined : shipment?.id,
      category: input.category === expense?.category && operation === 'edit' ? undefined : input.category,
      reason: input.reason,
    };
    if (operation === 'edit') {
      Object.assign(payload, {
        at: input.at === localDateTime(new Date(original.at)) ? undefined : utc(String(input.at)),
        amount: input.amount,
        supplier: input.supplier,
        source: input.source,
        locationId: input.locationId,
        shiftId: input.shiftId,
        notes: input.notes,
        evidenceId: input.evidenceId ?? (input.removePhoto ? null : undefined),
      });
    }
    if (operation === 'split')
      payload.splits = Array.from({ length: lineCount }, (_, i) => ({
        category: input['category' + i],
        amount: input['amount' + i],
        notes: input['partNotes' + i],
      }));
    if (operation === 'to_purchase' || editItems) payload.items = items;
    planExpenseCorrection(state, payload, new Date().toISOString());
    setPreview(payload);
  };
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run('v4', preview!);
      app.toast(result.message);
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const splitTotal = Array.from(
    { length: lineCount },
    (_, i) => parseMoney(values['amount' + i] ?? split?.[i]?.amount) ?? 0,
  ).reduce((sum, amount) => sum + amount, 0);
  let plan: ReturnType<typeof planExpenseCorrection> | undefined;
  if (preview) {
    try {
      plan = planExpenseCorrection(state, preview, new Date().toISOString());
    } catch {
      /* A new version can arrive while this dialog is open. */
    }
  }
  return (
    <Modal title={'Corregir ' + (isPurchase ? 'compra' : 'gasto')} onClose={onClose}>
      <div className="fields-form">
        <label className="field">
          Corrección
          <select
            aria-label="Corrección"
            value={operation}
            onChange={(event) => {
              const next = event.target.value as ExpenseCorrectionAction;
              setOperation(next);
              setValues({});
              setLineCount(next === 'split' ? (split?.length ?? 2) : 1);
              setSource(expense?.source ?? 'cash');
              setPreview(undefined);
            }}
          >
            {options.map((option) => (
              <option key={option} value={option}>
                {expenseCorrectionLabels[option]}
              </option>
            ))}
          </select>
        </label>
        {operation === 'void' && (
          <p className="notice warning">
            Si la plata sí salió, conserva el pago del turno con Editar o Convertir en gasto.
          </p>
        )}
        <div hidden={!!preview}>
          {operation === 'to_purchase' && <SnapshotDetails title="Gasto registrado" value={{ expense }} />}
          {operation === 'edit' && shipment && !editItems && (
            <p>Termina de conciliar la recepción para cambiar sus artículos.</p>
          )}
          {operation === 'to_purchase' || editItems ? (
            <PurchaseForm
              key={operation}
              fields={fields}
              initialItems={editItems ? shipment.items : undefined}
              fixedLineAmounts={!!editItems}
              paidAmount={
                expense
                  ? (parseMoney(values.amount) ?? expense.amount)
                  : shipment?.items.reduce((sum, line) => sum + purchaseLineAmount(line), 0)
              }
              inventorySummary={operation === 'to_purchase'}
              onValuesChange={(next) => {
                setValues(next);
                if (operation === 'edit' && next.source) setSource(next.source);
              }}
              onSubmit={valueToPreview}
              submit="Ver vista previa"
            />
          ) : (
            <FieldsForm
              key={operation}
              fields={fields}
              onValuesChange={(next) => {
                setValues(next);
                if (operation === 'edit' && next.source) setSource(next.source);
              }}
              onSubmit={valueToPreview}
              submit="Ver vista previa"
            >
              {operation === 'split' && (
                <div>
                  <p>
                    Desglose {money(splitTotal)} · Monto del gasto {money(expense!.amount)}
                  </p>
                  <div className="button-row">
                    <button
                      type="button"
                      className="text-button"
                      disabled={lineCount >= 20}
                      onClick={() => setLineCount((n) => n + 1)}
                    >
                      Agregar categoría
                    </button>
                    {lineCount > 2 && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => setLineCount((n) => n - 1)}
                      >
                        Quitar última categoría
                      </button>
                    )}
                  </div>
                </div>
              )}
            </FieldsForm>
          )}
        </div>
        {preview && (
          <>
            {plan ? (
              <>
                <PreviewDetails plan={plan} />
                {plan.additionalToConfirm.length > 0 && (
                  <label>
                    <input
                      type="checkbox"
                      checked={preview.additionalItemsReceived === true}
                      onChange={(event) =>
                        setPreview({ ...preview, additionalItemsReceived: event.target.checked })
                      }
                    />{' '}
                    Las unidades adicionales ya llegaron
                  </label>
                )}
              </>
            ) : (
              <p className="notice warning">El registro cambió. Vuelve a abrir la corrección.</p>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="button-row">
              <button className="button secondary" onClick={() => setPreview(undefined)}>
                Volver a editar
              </button>
              <button
                className="button primary"
                disabled={!plan || busy || !app.online}
                onClick={() => void submit()}
              >
                Enviar corrección
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function PayrollCorrectionDialog({ expense, close }: { expense: Expense; close: () => void }) {
  const app = useApp();
  const { state } = app.data!;
  const payment = expense.payroll!;
  const [days, setDays] = useState(payment.days);
  const [addedDay, setAddedDay] = useState(payment.from);
  const [reason, setReason] = useState('');
  const [voided, setVoided] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const payload = {
    action: 'correct_expense',
    expenseId: expense.id,
    version: expense.correctionVersion ?? 0,
    operation: voided ? 'void' : 'edit',
    reason,
    payrollDays: voided ? undefined : days,
  };
  return (
    <Modal title={'Corregir nómina · ' + expense.supplier} onClose={close}>
      <form
        className="fields-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          try {
            planExpenseCorrection(state, payload, new Date().toISOString());
            const result = await app.run('v4', payload, { onlineOnly: true });
            app.toast(result.message);
            close();
          } catch (problem) {
            setError((problem as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          Acción
          <select
            value={voided ? 'void' : 'edit'}
            onChange={(event) => setVoided(event.target.value === 'void')}
          >
            <option value="edit">Editar los días del pago</option>
            <option value="void">Anular el pago</option>
          </select>
        </label>
        {!voided && (
          <>
            {days
              .toSorted((a, b) => a.date.localeCompare(b.date))
              .map((day) => (
                <div key={day.date} className="form-grid">
                  <label>
                    <input
                      type="checkbox"
                      checked={day.worked}
                      onChange={(event) =>
                        setDays(
                          days.map((row) => (row === day ? { ...row, worked: event.target.checked } : row)),
                        )
                      }
                    />{' '}
                    Trabajó el {day.date}
                  </label>
                  <label className="field">
                    Valor
                    <MoneyInput
                      amount={day.amount}
                      onChange={(_text, amount) =>
                        setDays(days.map((row) => (row === day ? { ...row, amount: amount ?? 0 } : row)))
                      }
                    />
                  </label>
                  <label className="field">
                    Nota
                    <input
                      maxLength={300}
                      value={day.note}
                      onChange={(event) =>
                        setDays(days.map((row) => (row === day ? { ...row, note: event.target.value } : row)))
                      }
                    />
                  </label>
                </div>
              ))}
            <div className="button-row">
              <label className="field">
                Agregar día
                <input
                  type="date"
                  min={payment.from}
                  max={payment.to}
                  value={addedDay}
                  onChange={(event) => setAddedDay(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="button secondary"
                disabled={
                  !addedDay ||
                  addedDay < payment.from ||
                  addedDay > payment.to ||
                  days.some((day) => day.date === addedDay)
                }
                onClick={() => {
                  const amount = payrollRate(state, addedDay);
                  setDays([
                    ...days,
                    { date: addedDay, worked: true, amount, defaultAmount: amount, note: '' },
                  ]);
                }}
              >
                Agregar
              </button>
            </div>
          </>
        )}
        <p>Otro administrador debe aprobar la corrección.</p>
        <label className="field">
          Motivo
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            maxLength={1500}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary" disabled={busy || !app.online}>
          Enviar corrección
        </button>
      </form>
    </Modal>
  );
}

export function ExpenseCorrectionActions({ expense, shipment: supplied }: Target) {
  const app = useApp();
  const { actor, state } = app.data!;
  const [open, setOpen] = useState<'correct' | 'history'>();
  if (actor.role !== 'admin') return null;
  const shipment = supplied ?? (expense && purchaseForExpense(state, expense));
  const reference = expense?.id ?? shipment?.id;
  const history = state.requests.filter(
    (request) => request.referenceId === reference && isExpenseCorrection(request),
  );
  const pending = history.some((request) => request.status === 'pending');
  const corrected = history.some((request) => request.status === 'approved');
  const available =
    expense?.status !== 'voided' && expense?.status !== 'rejected' && shipment?.status !== 'voided';
  return (
    <>
      {available && !pending && (
        <button className="text-button" disabled={!app.online} onClick={() => setOpen('correct')}>
          Corregir
        </button>
      )}
      {!!history.length && (
        <button className="text-button" onClick={() => setOpen('history')}>
          {pending
            ? 'Corrección pendiente'
            : corrected
              ? 'Corregido · Ver historial'
              : 'Ver historial de correcciones'}
        </button>
      )}
      {open === 'correct' &&
        createPortal(
          expense?.payroll ? (
            <PayrollCorrectionDialog expense={expense} close={() => setOpen(undefined)} />
          ) : (
            <CorrectionDialog target={{ expense, shipment }} onClose={() => setOpen(undefined)} />
          ),
          document.body,
        )}
      {open === 'history' &&
        createPortal(
          <Modal title="Historial de correcciones" onClose={() => setOpen(undefined)}>
            {history.toReversed().map((request) => (
              <ExpenseCorrectionReview key={request.id} request={request} />
            ))}
          </Modal>,
          document.body,
        )}
    </>
  );
}

export function ShiftExpenseCorrections({ shiftId }: { shiftId: string }) {
  const { state } = useApp().data!;
  const shift = state.shifts.find((row) => row.id === shiftId);
  const note = shift?.cashCorrections?.filter((row) => row.expenseId).at(-1);
  const references = new Set(
    state.requests
      .filter(isExpenseCorrection)
      .filter((request) => {
        const { before, after } = request.change!;
        return (
          readSnapshot(before).expense?.shiftId === shiftId ||
          readSnapshot(after).expense?.shiftId === shiftId
        );
      })
      .map((request) => request.referenceId),
  );
  const expenses = state.expenses.filter((item) => item.shiftId === shiftId || references.has(item.id));
  return (
    <details open>
      <summary>Compras y gastos del turno</summary>
      {note && <p>Ajustado por corrección del {date(note.at)}</p>}
      {expenses.map((expense) => (
        <div className="list-row" key={expense.id}>
          <span>
            {expense.category} · {expense.supplier} · {money(expense.amount)} · {stateNames[expense.status]}
            <ExpenseSplitDetails expense={expense} />
          </span>
          <div className="button-row">
            {expense.evidenceId && <EvidenceButton id={expense.evidenceId} />}
            <ExpenseCorrectionActions expense={expense} />
          </div>
        </div>
      ))}
      {!expenses.length && <p>Sin compras ni gastos del turno.</p>}
    </details>
  );
}
