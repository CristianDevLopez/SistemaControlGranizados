import { expenseCustodianId, expenseCustodianMessage } from '../domain/access.ts';
import { pendingCashExpenses } from '../domain/engine.ts';
import { useState } from 'react';
import type { Expense } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { money } from './components.tsx';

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
  onDecision: (approve: boolean) => void;
  label?: string;
}) {
  const app = useApp();
  const { actor, state } = app.data!;
  if (actor.role !== 'admin' || expense.status !== 'pending') return null;
  if (actor.id === expenseCustodianId(state, expense)) return <small>{expenseCustodianMessage}</small>;
  return (
    <>
      <button
        type="button"
        className="button small primary"
        disabled={!app.online}
        onClick={() => onDecision(true)}
      >
        Aprobar{label}
      </button>
      <button
        type="button"
        className="button small secondary"
        disabled={!app.online}
        onClick={() => onDecision(false)}
      >
        Rechazar{label}
      </button>
    </>
  );
}
