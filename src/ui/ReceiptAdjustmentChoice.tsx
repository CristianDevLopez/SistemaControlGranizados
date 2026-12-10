import { articles, stockBalances } from '../domain/engine.ts';
import {
  purchaseAdjustmentCompensations,
  purchaseAdjustmentCount,
  purchaseReceiptPreview,
} from '../domain/expense-correction.ts';
import type { State } from '../domain/types.ts';
import { date } from './components.tsx';

export function ReceiptAdjustmentChoice({
  state,
  movements,
  checked,
  onChange,
  retroactive = false,
}: {
  state: State;
  movements: { article: string; at: string; quantity: number }[];
  checked: boolean;
  onChange: (checked: boolean) => void;
  retroactive?: boolean;
}) {
  const adjustments = purchaseAdjustmentCompensations(state, movements);
  if (!adjustments.length) return null;
  const names = new Map(articles(state).map((article) => [article.id, article.name]));
  const balances = stockBalances(state);
  const after = stockBalances(
    purchaseReceiptPreview(state, movements, {
      undoAdjustment: checked,
      recordedAt: new Date().toISOString(),
      retroactive,
    }),
  );
  return (
    <div className="notice info">
      <label>
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />{' '}
        Deshacer ese ajuste
      </label>
      <p>Márcalo si esta misma mercancía ya se contó como sobrante.</p>
      {adjustments.map(({ adjustment, quantity, at }) => {
        const count = purchaseAdjustmentCount(state, adjustment);
        const origin =
          count &&
          { opening: 'Apertura', closing: 'Cierre', audit: 'Arqueo', receipt: 'Recepción' }[count.kind];
        return (
          <p key={adjustment.id}>
            {date(at)} · {origin ?? 'Ajuste de inventario'} ·{' '}
            {names.get(adjustment.article) ?? 'Artículo archivado'} · Sobrante {adjustment.quantity} · Se
            compensa {Math.abs(quantity)}
          </p>
        );
      })}
      {[...new Set(movements.map(({ article }) => article))].map((article) => (
        <p key={article} role="status">
          {names.get(article) ?? 'Artículo archivado'} · Inventario {balances[article] ?? 0} →{' '}
          {after[article] ?? 0}
        </p>
      ))}
    </div>
  );
}
