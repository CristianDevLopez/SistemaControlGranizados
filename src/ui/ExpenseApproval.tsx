import { expenseCustodianId, expenseCustodianMessage } from '../domain/access.ts';
import { pendingCashExpenses } from '../domain/engine.ts';
import { expensePaid, expensePaymentAssignee } from '../domain/expense-payment.ts';
import { purchaseForExpense, purchaseReversalPreview } from '../domain/expense-correction.ts';
import { useState } from 'react';
import type { Expense } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, money } from './components.tsx';
import { expensePaymentFields, expensePaymentPayload } from './ExpensePaymentFields.ts';
import { purchaseInventoryText } from './PurchaseForm.tsx';

export function ClosingCashExpenses({ shiftId }: { shiftId: string }) {
  const app = useApp();
  const [error, setError] = useState('');
  const expenses = pendingCashExpenses(app.data!.state, shiftId);
  if (!expenses.length) return null;
  return (
    <section className="notice warning" aria-label="Gastos en efectivo por aprobar">
      <strong>Resuelve estos gastos antes de aprobar el cierre</strong>
      {expenses.map((expense) => (
        <div className="list-row" key={expense.id}>
          <span>
            {expense.category} · {expense.supplier} · {money(expense.amount)}
          </span>
          <div className="button-row">
            <ExpenseApproval
              expense={expense}
              onDecision={async (approve) => {
                setError('');
                try {
                  const result = await app.run(
                    'approve_expense',
                    { expenseId: expense.id, approve },
                    { onlineOnly: true },
                  );
                  app.toast(result.message);
                } catch (failure) {
                  setError((failure as Error).message);
                }
              }}
            />
          </div>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function ExpenseApproval({
  expense,
  onDecision,
  label = '',
}: {
  expense: Expense;
  onDecision: (approve: boolean) => void | Promise<void>;
  label?: string;
}) {
  const app = useApp();
  const { actor, state, profiles } = app.data!;
  const [reject, setReject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [payment, setPayment] = useState<'decline' | 'register'>();
  const [mode, setMode] = useState('own');
  const [error, setError] = useState('');
  if (actor.role !== 'admin' || !['pending', 'approved'].includes(expense.status)) return null;
  const costReview = expense.status === 'pending' && actor.id !== expenseCustodianId(state, expense);
  const payReview = expensePaymentAssignee(expense) === actor.id;
  const purchase = purchaseForExpense(state, expense);
  const reversal = reject && purchase && purchaseReversalPreview(state, purchase, new Date().toISOString());
  const canReject =
    !purchase ||
    (purchase.status !== 'partial' &&
      state.receipts
        .filter((receipt) => receipt.shipmentId === purchase.id)
        .every((receipt) => receipt.immediate));
  const paymentDecision = async (paymentAction: string, data = {}) => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run(
        'approve_expense',
        { expenseId: expense.id, paymentAction, ...data },
        { onlineOnly: true },
      );
      app.toast(result.message);
      setPayment(undefined);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {purchase && <p>{purchaseInventoryText(state, purchase.items)}</p>}
      {expense.description && <p>{expense.description}</p>}
      {expense.payment?.status === 'unpaid' && (
        <p>Por pagar{expense.payment.note ? ' · ' + expense.payment.note : ''}</p>
      )}
      {expense.payment?.status === 'pending_confirmation' && (
        <p>
          Pago pendiente de confirmar ·{' '}
          {state.locations.find((account) => account.id === expense.locationId)?.name} ·{' '}
          {money(expense.amount)}
        </p>
      )}
      {payReview && expense.payment?.status === 'pending_confirmation' && (
        <>
          <p>
            {purchase ? 'Compra' : 'Gasto'} · {expense.supplier} · {money(expense.amount)}. Registró{' '}
            {profiles.find((profile) => profile.id === expense.by)?.name ?? 'Usuario no disponible'}.
          </p>
          <button
            type="button"
            className="button small primary"
            disabled={busy || !app.online}
            onClick={() => void paymentDecision('confirm')}
          >
            Sí, lo pagué
          </button>
          <button
            type="button"
            className="button small secondary"
            disabled={busy || !app.online}
            onClick={() => setPayment('decline')}
          >
            No lo pagué
          </button>
        </>
      )}
      {payReview && expense.payment?.status === 'unpaid' && (
        <button
          type="button"
          className="button small secondary"
          disabled={busy || !app.online}
          onClick={() => {
            setMode('own');
            setPayment('register');
          }}
        >
          Registrar pago
        </button>
      )}
      {expense.status === 'pending' && !costReview && <small>{expenseCustodianMessage}</small>}
      {costReview && (
        <>
          <button
            type="button"
            className="button small primary"
            disabled={!app.online || busy}
            onClick={() => onDecision(true)}
          >
            Aprobar{label}
          </button>
          <button
            type="button"
            className="button small secondary"
            disabled={!app.online || busy || !canReject}
            onClick={() => (purchase ? setReject(true) : onDecision(false))}
          >
            Rechazar{label}
          </button>
          {!canReject && <p>Resuelve las recepciones registradas antes de rechazar la compra.</p>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {reject && (
        <Modal title="Rechazar compra" onClose={() => !busy && setReject(false)}>
          <div className="fields-form">
            {reversal && reversal.impacts.length > 0 ? (
              <>
                {reversal.impacts.map(({ article, before, after }) => {
                  const quantity = Math.abs(after - before);
                  const items = purchaseInventoryText(state, [{ article, quantity: quantity || after }]);
                  return (
                    <p key={article}>
                      {quantity === 0
                        ? `El saldo se mantiene en ${items}.`
                        : `${after < before ? 'Se retira del inventario' : 'Se agrega al inventario'} ${items}. Saldo ${before} → ${after}.`}
                    </p>
                  );
                })}
                {reversal.compensated && <p>El reverso también compensa un ajuste de conteo.</p>}
              </>
            ) : (
              <p>Se anula el envío y se retira la tarea de recepción.</p>
            )}
            {expense.source === 'cash' && (
              <p>Se devuelven {money(expense.amount)} al efectivo esperado del turno.</p>
            )}
            {expense.source === 'treasury' && expensePaid(expense) && (
              <p>Se devuelven {money(expense.amount)} al saldo esperado de la cuenta.</p>
            )}
            <div className="button-row">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => setReject(false)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="button primary"
                disabled={busy || !app.online}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onDecision(false);
                    setReject(false);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Confirmar rechazo
              </button>
            </div>
          </div>
        </Modal>
      )}
      {payment && (
        <Modal
          title={payment === 'decline' ? 'Devolver pago' : 'Registrar pago'}
          onClose={() => !busy && setPayment(undefined)}
        >
          <FieldsForm
            fields={
              payment === 'decline'
                ? [{ name: 'notes', label: 'Motivo', type: 'textarea', required: true }]
                : expensePaymentFields(state, actor, profiles, mode, {
                    allowUnpaid: false,
                    initialMode: 'own',
                  })
            }
            onValuesChange={(values) => setMode(values.paymentMode)}
            onCancel={() => setPayment(undefined)}
            onSubmit={async (values) =>
              paymentDecision(
                payment,
                payment === 'decline'
                  ? values
                  : expensePaymentPayload(values.paymentMode, values.paymentAccount),
              )
            }
          />
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
    </>
  );
}
