import { useState } from 'react';
import { hasPermission } from '../domain/access.ts';
import { merchandiseArrivals, remainingShipmentQuantity } from '../domain/v4-runtime.ts';
import { purchaseAdjustedCount, purchaseReceiptPreview } from '../domain/expense-correction.ts';
import { receiptBeforeCountDate } from '../domain/receipt-review.ts';
import { articles } from '../domain/engine.ts';
import { candies } from '../domain/v4-catalog.ts';
import type { Count, Shipment, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { date, localDateTime, Modal, utc } from './components.tsx';
import { ReceiptAdjustmentChoice } from './ReceiptAdjustmentChoice.tsx';
import { purchaseInventoryText } from './PurchaseForm.tsx';
import { V4Reception } from './V4Reception.tsx';

export function pendingMerchandise(state: State) {
  return state.shipments.filter((item) => item.status === 'in_transit' || item.status === 'partial');
}

export function remainingMerchandise(state: State, shipment: Shipment) {
  return shipment.items
    .map((item) => ({ ...item, quantity: remainingShipmentQuantity(state, shipment, item.article) }))
    .filter((item) => item.quantity > 0);
}

export function ReceiveMerchandise({ shipment, label = 'Recibir' }: { shipment: Shipment; label?: string }) {
  const app = useApp();
  const { actor } = app.data!;
  const [open, setOpen] = useState(false);
  const allowed = hasPermission(actor, 'inventory');
  return (
    <>
      <button
        type="button"
        className="button secondary small"
        disabled={!allowed || !app.online}
        onClick={() => setOpen(true)}
      >
        {!allowed ? 'La recibe un admin' : !app.online ? 'Necesita internet' : label}
      </button>
      {open && <V4Reception initialShipment={shipment} onClose={() => setOpen(false)} />}
    </>
  );
}

export function MerchandiseArrivals() {
  const { state, actor } = useApp().data!;
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const arrivals = merchandiseArrivals(state, actor).filter(
    ({ id }) => !acknowledged.includes(id) && localStorage.getItem('dexter:received:' + id) !== '1',
  );
  return arrivals.map(({ id, at, items }) => (
    <section className="notice info" key={id}>
      <strong>Llegó mercancía</strong>
      <p>
        {purchaseInventoryText(
          state,
          Object.entries(items).map(([article, quantity]) => ({ article, quantity })),
        )}{' '}
        · {date(at)}. Ya está en el inventario.
      </p>
      <button
        type="button"
        className="button secondary small"
        onClick={() => {
          localStorage.setItem('dexter:received:' + id, '1');
          setAcknowledged((current) => [...current, id]);
        }}
      >
        Entendido
      </button>
    </section>
  ));
}

export function MerchandiseInTransit({
  beforeCount,
  onContinue,
  onClose,
}: {
  beforeCount?: boolean;
  onContinue?: () => void;
  onClose?: () => void;
} = {}) {
  const { state } = useApp().data!;
  const shipments = pendingMerchandise(state);
  const content = shipments.map((shipment) => (
    <section className="notice info" key={shipment.id}>
      {shipment.status === 'partial' ? (
        <>
          {remainingMerchandise(state, shipment).map(({ article, quantity }) => {
            const total = shipment.items.find((item) => item.article === article)!.quantity;
            const flavor = state.flavors.find((item) => article === 'sealed_bag:' + item.id);
            const name = flavor
              ? 'bolsas de ' + flavor.name
              : articles(state).find((item) => item.id === article)?.name;
            return (
              <p key={article}>
                {quantity === 1 ? 'Falta' : 'Faltan'} {quantity} de {total} {name ?? 'unidades'}
              </p>
            );
          })}
          <p>Cuando llegue, cuéntala y regístrala aquí.</p>
        </>
      ) : (
        <p>
          Viene mercancía · {purchaseInventoryText(state, remainingMerchandise(state, shipment))} · Compra del{' '}
          {date(shipment.at)}
        </p>
      )}
      <ReceiveMerchandise shipment={shipment} label={beforeCount ? 'Sí, recibir ahora' : 'Recibir'} />
    </section>
  ));
  if (!beforeCount) return content;
  return (
    <Modal
      title={shipments.length ? 'Hay mercancía en camino. ¿Ya llegó?' : 'Mercancía recibida'}
      onClose={onClose!}
    >
      {content}
      <button type="button" className="button primary" onClick={onContinue}>
        {shipments.length ? 'Todavía no · Seguir contando' : 'Seguir contando'}
      </button>
    </Modal>
  );
}

export function ClosingMerchandise({ count }: { count: Count }) {
  const { state } = useApp().data!;
  const adjusted = purchaseAdjustedCount(state, count);
  return pendingMerchandise(state)
    .filter((shipment) => shipment.at <= (count.cutoffAt ?? count.at))
    .flatMap((shipment) =>
      remainingMerchandise(state, shipment)
        .filter((line) => (adjusted.differences?.[line.article] ?? 0) >= line.quantity)
        .map(({ article, quantity }) => (
          <ClosingReceipt
            key={shipment.id + article}
            shipment={shipment}
            count={count}
            article={article}
            quantity={quantity}
          />
        )),
    );
}

function ClosingReceipt({
  shipment,
  count,
  article,
  quantity,
}: {
  shipment: Shipment;
  count: Count;
  article: string;
  quantity: number;
}) {
  const app = useApp();
  const { state, actor } = app.data!;
  const [undoAdjustment, setUndoAdjustment] = useState(false);
  const [earlier, setEarlier] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const cutoff = count.cutoffAt ?? count.at;
  const effectiveAt = earlier && input ? utc(input) : receiptBeforeCountDate(shipment.at, cutoff);
  const valid =
    Date.parse(effectiveAt) >= Date.parse(shipment.at) && Date.parse(effectiveAt) <= Date.parse(cutoff);
  const factor = candies(state).find((c) => c.id === article)?.perBag ?? 1;
  const movements = [{ article, quantity: quantity * factor, at: effectiveAt }];
  const affected = state.counts.filter((row) => {
    const at = Date.parse(row.cutoffAt ?? row.at);
    return (
      row.id !== count.id &&
      at >= Date.parse(effectiveAt) &&
      at < Date.parse(cutoff) &&
      Object.hasOwn(row.items, article)
    );
  });
  const after = valid
    ? purchaseReceiptPreview(state, movements, {
        undoAdjustment,
        recordedAt: new Date().toISOString(),
        retroactive: true,
      })
    : state;
  const difference = (row: Count) =>
    `${purchaseAdjustedCount(state, row).differences?.[article] ?? 0} → ${purchaseAdjustedCount(after, row).differences?.[article] ?? 0}`;
  return (
    <section className="notice warning">
      <p>
        Hay {purchaseInventoryText(state, [{ article, quantity }])} en una compra del {date(shipment.at)} sin
        recibir.
      </p>
      <p>Entrada {earlier ? date(effectiveAt) : 'justo antes del conteo del ' + date(cutoff)}.</p>
      <label>
        <input
          type="checkbox"
          checked={earlier}
          onChange={(event) => {
            setEarlier(event.target.checked);
            setUndoAdjustment(false);
          }}
        />{' '}
        Elegir una fecha anterior
      </label>
      {earlier && (
        <label className="field">
          Fecha y hora de llegada en Colombia
          <input
            type="datetime-local"
            value={input}
            min={localDateTime(new Date(shipment.at))}
            max={localDateTime(new Date(cutoff))}
            onChange={(event) => {
              setInput(event.target.value);
              setUndoAdjustment(false);
            }}
          />
        </label>
      )}
      {valid && (
        <>
          <p role="status">Diferencia de este conteo {difference(count)}.</p>
          {earlier &&
            affected.map((row) => (
              <p key={row.id}>
                Conteo del {date(row.cutoffAt ?? row.at)} · Diferencia {difference(row)}.
              </p>
            ))}
          <ReceiptAdjustmentChoice
            state={state}
            movements={movements}
            checked={undoAdjustment}
            onChange={setUndoAdjustment}
            retroactive
          />
        </>
      )}
      <button
        type="button"
        className="button secondary"
        disabled={actor.role !== 'admin' || !app.online || busy || !valid || (earlier && !input)}
        onClick={async () => {
          setBusy(true);
          try {
            const result = await app.run(
              'v4',
              {
                action: 'receive_before_closing',
                shiftId: count.shiftId,
                shipmentId: shipment.id,
                article,
                undoAdjustment,
                ...(earlier && { effectiveAt }),
              },
              { onlineOnly: true },
            );
            app.toast(result.message);
          } catch (error) {
            app.toast((error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        Ya estaban en el local
      </button>
    </section>
  );
}

export function useMerchandiseBeforeCount() {
  const { state } = useApp().data!;
  const [next, setNext] = useState<() => void>();
  return {
    beforeCount(action: () => void) {
      if (state.settings[0].v4Enabled && pendingMerchandise(state).length) setNext(() => action);
      else action();
    },
    merchandisePrompt: next && (
      <MerchandiseInTransit
        beforeCount
        onContinue={() => {
          setNext(undefined);
          next();
        }}
        onClose={() => setNext(undefined)}
      />
    ),
  };
}
