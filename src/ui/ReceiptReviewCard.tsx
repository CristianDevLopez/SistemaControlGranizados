import { useState } from 'react';
import { articles } from '../domain/engine.ts';
import { purchaseLineAmount } from '../domain/expense-correction.ts';
import { receiptIssues, receiptLineReview, receiptReviewLabel } from '../domain/receipt-review.ts';
import type { Receipt, Shipment } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, FieldsForm, Modal, date, money } from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';

export function ReceiptPurchaseDetails({ shipment }: { shipment: Shipment }) {
  const { state } = useApp().data!;
  const expense = state.expenses.find((item) => item.id === shipment.expenseId);
  const amount = expense?.amount ?? shipment.items.reduce((sum, line) => sum + purchaseLineAmount(line), 0);
  return (
    <p>
      {shipment.supplier} · {shipment.from} · {date(shipment.at)} · {money(amount)}
    </p>
  );
}

export function ReceiptReviewCard({ receipt }: { receipt: Receipt }) {
  const app = useApp();
  const { state, actor, profiles } = app.data!;
  const [selected, setSelected] = useState<string>();
  const shipment = state.shipments.find((item) => item.id === receipt.shipmentId);
  if (!shipment || shipment.status === 'voided' || actor.role !== 'admin') return null;
  const names = new Map(articles(state).map((item) => [item.id, item.name]));
  const issues = receiptIssues(receipt);
  const clean = receiptReviewLabel(receipt);
  return (
    <section className="notice info">
      <strong>{issues.length ? 'Recepción con novedades' : 'Recepción revisada'}</strong>
      <ReceiptPurchaseDetails shipment={shipment} />
      <p>
        Recibió {profiles.find((profile) => profile.id === receipt.by)?.name ?? 'Usuario no disponible'} ·{' '}
        {date(receipt.at)}
      </p>
      {receipt.notes && <p>{receipt.notes}</p>}
      {clean && <Badge tone="green">{clean}</Badge>}
      <ul>
        {Object.keys({ ...receipt.expected, ...receipt.items }).map((article) => {
          const received = receipt.items[article] ?? 0;
          const expected =
            receipt.expected?.[article] ??
            shipment.items.find((item) => item.article === article)?.quantity ??
            0;
          const damage = receipt.damaged[article] ?? 0;
          const missing = Math.max(0, expected - received);
          const photos = receipt.photos?.[article] ?? [];
          const reviewed = receiptLineReview(state, receipt, article);
          const name = names.get(article) ?? 'Artículo archivado';
          return (
            <li key={article}>
              <p>
                {name} · {received} de {expected} recibidos
              </p>
              {damage > 0 && <p>Dañados {damage}</p>}
              {missing > 0 && (
                <p>
                  Faltan {missing} ·{' '}
                  {receipt.missing?.[article] === 'later' ? 'Viene después' : 'Faltante definitivo'}
                </p>
              )}
              {received > expected && <p>Sobrante {received - expected}</p>}
              {photos.map((id) => (
                <EvidenceButton key={id} id={id} />
              ))}
              {reviewed && <p>Revisado · {reviewed.notes}</p>}
              {issues.includes(article) && !reviewed && actor.id !== receipt.by && (
                <button
                  type="button"
                  className="button small secondary"
                  disabled={!app.online}
                  onClick={() => setSelected(article)}
                >
                  Revisar {name}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <a href={'#purchases?compra=' + shipment.id}>Ver compra</a>
      {selected && (
        <Modal
          title={'Revisar recepción · ' + (names.get(selected) ?? 'Artículo archivado')}
          onClose={() => setSelected(undefined)}
        >
          <FieldsForm
            fields={[
              ...(receipt.damaged[selected] > 0
                ? [
                    {
                      name: 'good',
                      label: 'Dañados que sí se pueden usar',
                      type: 'number' as const,
                      min: 0,
                      max: receipt.damaged[selected],
                      value: 0,
                    },
                  ]
                : []),
              { name: 'notes', label: 'Nota de revisión', type: 'textarea', required: true },
            ]}
            submit="Confirmar revisión"
            onCancel={() => setSelected(undefined)}
            onSubmit={async ({ good, notes }) => {
              await app.run(
                'v4',
                {
                  action: 'review_receipt',
                  receiptId: receipt.id,
                  article: selected,
                  good: good ?? 0,
                  notes,
                },
                { onlineOnly: true },
              );
              setSelected(undefined);
              app.toast('Revisión registrada.');
            }}
          />
        </Modal>
      )}
    </section>
  );
}
