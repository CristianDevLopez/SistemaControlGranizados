import { reconciledCount } from '../domain/turn-review.ts';
import { purchaseAdjustedCount } from '../domain/expense-correction.ts';
import { duplicateSupplyIds } from '../domain/article-names.ts';
import { withoutRetiredArticles } from '../domain/v5-inventory.ts';
import { useState } from 'react';
import {
  adjustableCountArticles,
  approvedInventoryUpdatesSince,
  isLegacyCoolerArticle,
  articles,
  countInventoryAdjustment,
  physicalArticles,
  stockBalances,
} from '../domain/engine.ts';
import type { Count, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, date, money, type Field } from './components.tsx';
import { transferAccountName } from './payment-labels.ts';

export function openingItemsField(state: State): Field {
  const duplicates = duplicateSupplyIds(state);
  return {
    name: 'openingItems',
    label: 'Artículos adicionales para contar al abrir',
    type: 'multiselect',
    options: withoutRetiredArticles(state, physicalArticles(state))
      .filter(({ id }) => !id.startsWith('cup:') && !duplicates.has(id))
      .map(({ id, name }) => ({ value: id, label: name })),
  };
}

export function CountReviewDialog({ count, onClose }: { count: Count; onClose: () => void }) {
  const app = useApp();
  const { state, profiles } = app.data!;
  const [adjusting, setAdjusting] = useState<Record<string, number> | null>(null);
  const adjustable = count.auditScope ? [] : adjustableCountArticles(state, count);
  const adjustmentEvent = countInventoryAdjustment(state, count.id);
  const adjustment = adjustmentEvent?.inventoryAdjustment;
  const label = (id?: string) => profiles.find((p) => p.id === id)?.name ?? 'Sin registro';
  const updated = approvedInventoryUpdatesSince(state, count);
  const shift = state.shifts.find((item) => item.id === count.shiftId);
  const preview =
    shift && count.kind === 'opening' && !count.auditScope
      ? reconciledCount(state, shift, count)
      : purchaseAdjustedCount(state, count);
  const rows = [
    ...(count.cash === undefined
      ? []
      : [
          {
            key: 'cash',
            name: 'Efectivo',
            counted: money(count.cash),
            expected: money(count.expectedCash ?? 0),
            difference: count.difference ?? 0,
            monetary: true,
          },
        ]),
    ...Object.entries(count.payments ?? {}).map(([key, amount]) => ({
      key,
      name: `${count.kind === 'opening' ? 'Saldo de apertura' : 'Transferencias'} · ${count.paymentLabels?.[key] ?? key}`,
      counted: money(amount),
      expected: money(count.expectedPayments?.[key] ?? 0),
      difference: count.paymentDifferences?.[key] ?? 0,
      monetary: true,
    })),
    ...Object.entries(count.items)
      .filter(([key]) => !isLegacyCoolerArticle(key))
      .map(([key, amount]) => {
        const article = articles(state).find((a) => a.id === key),
          unit = key.startsWith('liquid:') ? 'oz' : (article?.unit ?? 'unidades');
        return {
          key,
          name: count.itemLabels?.[key] ?? article?.name ?? key,
          counted: `${amount} ${unit}`,
          expected: `${preview.expectedItems?.[key] ?? 0} ${unit}`,
          difference: preview.differences?.[key] ?? 0,
          monetary: false,
        };
      }),
  ];
  if (adjusting && !adjustment) {
    return (
      <Modal title="Ajustar inventario al conteo" onClose={() => setAdjusting(null)}>
        <p className="modal-intro">
          Los valores iniciales vienen del conteo del {date(count.at)}. Si hubo ventas, entradas o mermas
          desde entonces, actualiza las cantidades tras verificar las existencias de hoy.
        </p>
        <FieldsForm
          fields={[
            ...adjustable.map(({ id, name, unit }) => ({
              name: id,
              label: `${name} (${unit}) · registrado ${adjusting[id] ?? 0}`,
              type: 'number' as const,
              value: updated.has(id) ? (adjusting[id] ?? 0) : count.items[id],
              min: 0,
              step: '1',
              required: true,
            })),
            { name: 'notes', label: 'Motivo del ajuste', type: 'textarea', required: true },
            {
              name: 'confirmed',
              label: 'Verifiqué las cantidades físicas actuales',
              type: 'checkbox',
              required: true,
            },
          ]}
          submit="Proponer ajuste de inventario"
          onCancel={() => setAdjusting(null)}
          onSubmit={async ({ notes, confirmed, ...items }) => {
            await app.run('adjust_count_inventory', {
              countId: count.id,
              items,
              notes,
              confirmed,
              expectedItems: adjusting,
            });
            setAdjusting(null);
          }}
        />
      </Modal>
    );
  }
  return (
    <Modal
      title={count.kind === 'audit' ? 'Revisión del arqueo sorpresa' : 'Revisión del conteo'}
      onClose={onClose}
    >
      <p className="modal-intro">
        Contado por {label(count.by)} · {date(count.at)}.
        {count.requestedBy && ` Solicitado por ${label(count.requestedBy)} · ${date(count.requestedAt)}.`}
        {count.kind === 'audit' && ' Los valores esperados corresponden al corte guardado al solicitarlo.'}
        {count.kind === 'opening' &&
          count.auditId &&
          ' Los valores esperados corresponden al corte de apertura.'}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Ítem solicitado</th>
              <th>Contado / verificado</th>
              <th>{preview === count ? 'Esperado original' : 'Esperado en revisión'}</th>
              <th>Diferencia</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <td>{row.name}</td>
                <td>
                  {row.counted}
                  {adjustment?.items[row.key] !== undefined && (
                    <small>Existencia confirmada: {adjustment.items[row.key]}</small>
                  )}
                </td>
                <td>{row.expected}</td>
                <td className={row.difference ? 'negative' : ''}>
                  {row.monetary ? money(row.difference) : row.difference}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {count.notes && <p>Novedades: {count.notes}</p>}
      {adjustmentEvent && adjustment && (
        <p>
          Inventario ajustado por {label(adjustmentEvent.by)} · {date(adjustmentEvent.receivedAt)}.{' '}
          {adjustment.notes}
        </p>
      )}
      <div className="form-actions">
        {adjustable.length > 0 && !adjustment && !count.global && (
          <button
            className="button primary"
            disabled={!app.online || !!state.settings[0].auditId}
            onClick={() => {
              const balances = stockBalances(state);
              setAdjusting(Object.fromEntries(adjustable.map(({ id }) => [id, balances[id] ?? 0])));
            }}
          >
            Ajustar inventario al conteo
          </button>
        )}
        <button className="button secondary" onClick={onClose}>
          Cerrar revisión
        </button>
      </div>
    </Modal>
  );
}
