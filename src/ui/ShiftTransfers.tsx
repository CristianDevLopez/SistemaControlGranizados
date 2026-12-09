import type { Shift } from '../domain/types.ts';
import { shiftTransfers } from '../domain/turn-review.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, date, money } from './components.tsx';

export function ShiftTransfers({ shift, archived }: { shift: Shift; archived: boolean }) {
  const app = useApp();
  const { state, profiles } = app.data!;
  const payments = shiftTransfers(state, shift);
  if (!payments.length) return null;
  return (
    <details open>
      <summary>Transferencias del turno</summary>
      <ul>
        {payments.map((payment) => {
          const decision = shift.operationsReview?.verifiedTransfers?.[payment.id];
          const account = state.locations.find((item) => item.id === payment.accountId);
          const order = state.orders.find((item) => item.id === payment.orderId);
          const reviewer = profiles.find((item) => item.id === decision?.by)?.name ?? 'Administrador';
          return (
            <li key={payment.id}>
              <strong>#{order?.number ?? '—'}</strong> · {account?.name ?? 'Transferencia'} ·{' '}
              {money(payment.amount)}
              {payment.reference && ` · Ref. ${payment.reference}`}{' '}
              {decision ? (
                <Badge tone={decision.missing ? 'red' : 'green'}>
                  {decision.missing
                    ? `Transferencia no recibida · ${money(-payment.amount)} ·`
                    : 'Verificada por'}{' '}
                  {reviewer} · {date(decision.at)}
                </Badge>
              ) : (
                <Badge tone="orange">Sin verificar</Badge>
              )}
              {!archived && !decision && (
                <div className="button-row">
                  {[false, true].map((missing) => (
                    <button
                      type="button"
                      key={String(missing)}
                      className="button small secondary"
                      disabled={!app.online}
                      onClick={async () => {
                        try {
                          const result = await app.run(
                            'review_shift',
                            { shiftId: shift.id, paymentId: payment.id, action: 'verify_transfer', missing },
                            { onlineOnly: true },
                          );
                          app.toast(result.message);
                        } catch (error) {
                          app.toast((error as Error).message);
                        }
                      }}
                    >
                      {missing ? 'No llegó' : 'Marcar verificada'}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
