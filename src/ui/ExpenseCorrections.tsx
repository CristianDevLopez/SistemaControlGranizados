import { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  expenseCorrectionCanApprove,
  expenseCorrectionLabels,
  expenseCountEffects,
  expenseMoneyEffects,
  isExpenseCorrection,
  planExpenseCorrection,
  purchaseForExpense,
  type ExpenseCorrectionAction,
  type ExpenseInventoryTiming,
} from '../domain/expense-correction.ts';
import { articles } from '../domain/engine.ts';
import { candies, expenseCategories } from '../domain/v4-catalog.ts';
import type { Expense, Request, Shipment, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { parseMoney } from '../lib/money.ts';
import { date, FieldsForm, localDateTime, Modal, money, stateNames, utc, type Field } from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';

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
    expense?.source === 'cash'
      ? 'Caja del turno · ' + date(state.shifts.find((shift) => shift.id === expense.shiftId)?.openedAt)
      : expense?.source === 'treasury'
        ? (state.locations.find((account) => account.id === expense.locationId)?.name ?? 'Cuenta')
        : expense?.source === 'personal'
          ? 'Bolsillo de administrador'
          : 'Pago sin registrar';
  const amount =
    expense?.amount ?? purchase!.items.reduce((sum, line) => sum + line.quantity * line.unitCost, 0);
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
          {names.get(line.article) ?? line.article} · {line.quantity} × {money(line.unitCost)}
        </p>
      ))}
      {Object.entries(value.inventory ?? {}).map(([article, delta]) => (
        <p key={article}>
          {names.get(article) ?? article} · Inventario {delta > 0 ? '+' : ''}
          {delta}
        </p>
      ))}
    </div>
  );
}

function PreviewDetails({ plan }: { plan: ReturnType<typeof planExpenseCorrection> }) {
  const { state } = useApp().data!;
  return (
    <>
      <SnapshotDetails title="Antes" value={readSnapshot(plan.before)} />
      <SnapshotDetails title="Después" value={readSnapshot(plan.after)} />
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
  const { profiles } = useApp().data!;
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
      <SnapshotDetails title="Antes" value={readSnapshot(change.before)} />
      <SnapshotDetails title="Después" value={readSnapshot(change.after)} />
    </article>
  );
}

export function ExpenseCorrectionReview({ request }: { request: Request }) {
  const app = useApp();
  const { actor, state } = app.data!;
  const [timing, setTiming] = useState<ExpenseInventoryTiming>('original');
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
  const counts = plan ? expenseCountEffects(state, plan) : [];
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
              {expenseMoneyEffects(state, plan).map((effect) => (
                <p key={effect.id}>
                  {effect.label} · {money(effect.before)} → {money(effect.after)}
                </p>
              ))}
            </div>
          )}
          {plan?.action === 'to_purchase' && (
            <>
              <label className="field">
                ¿Cuándo entra al inventario?
                <select
                  value={timing}
                  onChange={(event) => setTiming(event.target.value as ExpenseInventoryTiming)}
                >
                  <option value="original">En la fecha original · {date(plan.originalAt)}</option>
                  <option value="approval">En el momento de aprobar</option>
                </select>
              </label>
              {timing === 'original' ? (
                counts.length ? (
                  <div>
                    <strong>Diferencias en conteos posteriores</strong>
                    {counts.map((row) => (
                      <p key={row.countId + row.article}>
                        {
                          { opening: 'Apertura', closing: 'Cierre', audit: 'Arqueo', receipt: 'Recepción' }[
                            row.kind
                          ]
                        }
                        {' · '}
                        {date(row.at)} · {names.get(row.article) ?? row.article} · {row.before} → {row.after}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p>La hora original no cambia las diferencias de conteos posteriores.</p>
                )
              ) : (
                <p>El ingreso al aprobar conserva las diferencias de los conteos ya registrados.</p>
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
    (row) => row.active !== false && (row.group === 'Mercancía e insumos') === purchase,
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
      if (source === 'cash')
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
      if (source === 'treasury')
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
  if (operation === 'to_purchase' || operation === 'to_expense') {
    const toPurchase = operation === 'to_purchase';
    fields.push(categoryField(state, toPurchase));
    if (toPurchase) {
      const excluded = new Set(candies(state).map((item) => item.id));
      const articleOptions = articles(state)
        .filter((row) => !excluded.has(row.id))
        .map((row) => ({ value: row.id, label: row.name }));
      for (let i = 0; i < lineCount; i++) {
        fields.push(
          {
            name: 'article' + i,
            label: 'Artículo ' + (i + 1),
            type: 'select',
            required: true,
            options: articleOptions,
          },
          {
            name: 'quantity' + i,
            label: 'Cantidad ' + (i + 1),
            type: 'number',
            required: true,
            min: 0.001,
            step: 'any',
          },
          { name: 'unitCost' + i, label: 'Costo unitario ' + (i + 1), type: 'money', required: true, min: 0 },
        );
      }
    }
  }
  fields.push({ name: 'reason', label: 'Motivo de la corrección', type: 'textarea', required: true });
  const valueToPreview = (input: Record<string, unknown>) => {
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
    if (operation === 'to_purchase')
      payload.items = Array.from({ length: lineCount }, (_, i) => ({
        article: input['article' + i],
        quantity: input['quantity' + i],
        unitCost: input['unitCost' + i],
      }));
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
  const enteredTotal = Array.from({ length: lineCount }, (_, i) =>
    operation === 'split'
      ? (parseMoney(values['amount' + i] ?? split?.[i]?.amount) ?? 0)
      : (Number(values['quantity' + i]) || 0) * (parseMoney(values['unitCost' + i]) ?? 0),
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
            Si la plata sí salió, no lo anules: el turno quedará con un faltante. Usa Editar o Convertir en
            compra.
          </p>
        )}
        <div hidden={!!preview}>
          <FieldsForm
            key={operation}
            fields={fields}
            onValuesChange={(next) => {
              setValues(next);
              if (operation === 'edit' && next.source) setSource(next.source);
            }}
            onSubmit={async (input) => valueToPreview(input)}
            submit="Ver vista previa"
          >
            {(operation === 'to_purchase' || operation === 'split') && (
              <div>
                <p>
                  {operation === 'split' ? 'Desglose' : 'Artículos'} {money(enteredTotal)} · Monto del gasto{' '}
                  {money(expense!.amount)}
                </p>
                <div className="button-row">
                  <button
                    type="button"
                    className="text-button"
                    disabled={lineCount >= (operation === 'split' ? 20 : 100)}
                    onClick={() => setLineCount((n) => n + 1)}
                  >
                    {operation === 'split' ? 'Agregar categoría' : 'Agregar artículo'}
                  </button>
                  {lineCount > (operation === 'split' ? 2 : 1) && (
                    <button type="button" className="text-button" onClick={() => setLineCount((n) => n - 1)}>
                      {operation === 'split' ? 'Quitar última categoría' : 'Quitar último artículo'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </FieldsForm>
        </div>
        {preview && (
          <>
            {plan ? (
              <PreviewDetails plan={plan} />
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
          <CorrectionDialog target={{ expense, shipment }} onClose={() => setOpen(undefined)} />,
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
