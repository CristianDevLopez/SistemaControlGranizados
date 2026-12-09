import { articles } from '../domain/engine.ts';
import { purchaseAdjustmentCount } from '../domain/expense-correction.ts';
import type { State, StockMovement } from '../domain/types.ts';
import { date } from './components.tsx';

export function PurchaseAdjustmentHistory({
  state,
  movements,
}: {
  state: State;
  movements: StockMovement[];
}) {
  if (!movements.length) return null;
  const names = new Map(articles(state).map((row) => [row.id, row.name]));
  return (
    <details>
      <summary>Ajustes de conteo compensados</summary>
      {movements.map((row) => {
        const original = state.stock.find((item) => item.id === row.adjustmentId);
        const count = original && purchaseAdjustmentCount(state, original);
        const label =
          count &&
          { opening: 'Apertura', closing: 'Cierre', audit: 'Arqueo', receipt: 'Recepción' }[count.kind];
        return (
          <p key={row.id}>
            {names.get(row.article) ?? row.article} · {row.quantity > 0 ? '+' : ''}
            {row.quantity}
            {original && (
              <small>
                {count?.shiftId ? (
                  <a href={'#review?registro=' + count.shiftId}>Ajuste original</a>
                ) : (
                  'Ajuste original'
                )}
                {' · '}
                {label && label + ' · '}
                {date(count?.cutoffAt ?? count?.at ?? original.at)}
                {' · '}
                {original.quantity > 0 ? '+' : ''}
                {original.quantity}
              </small>
            )}
          </p>
        );
      })}
    </details>
  );
}
