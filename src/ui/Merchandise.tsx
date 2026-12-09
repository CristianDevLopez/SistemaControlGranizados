import { useState } from 'react';
import { hasPermission } from '../domain/access.ts';
import { merchandiseArrivals, remainingShipmentQuantity } from '../domain/v4-runtime.ts';
import { purchaseAdjustedCount, purchaseAdjustmentCompensations } from '../domain/expense-correction.ts';
import type { Count, Shipment, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { date, Modal } from './components.tsx';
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
      <p>
        Viene mercancía · {purchaseInventoryText(state, remainingMerchandise(state, shipment))} · Compra del{' '}
        {date(shipment.at)}
      </p>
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
  const app = useApp();
  const { state } = app.data!;
  const [undoAdjustment, setUndoAdjustment] = useState(true);
  const [busy, setBusy] = useState(false);
  const adjusted = purchaseAdjustedCount(state, count);
  return pendingMerchandise(state)
    .filter((shipment) => shipment.at <= (count.cutoffAt ?? count.at))
    .flatMap((shipment) =>
      remainingMerchandise(state, shipment)
        .filter((line) => (adjusted.differences?.[line.article] ?? 0) >= line.quantity)
        .map(({ article, quantity }) => (
          <section className="notice warning" key={shipment.id + article}>
            <p>
              Hay {purchaseInventoryText(state, [{ article, quantity }])} en una compra del{' '}
              {date(shipment.at)} sin recibir.
            </p>
            {purchaseAdjustmentCompensations(state, [{ article, quantity, at: shipment.at }]).length > 0 && (
              <label>
                <input
                  type="checkbox"
                  checked={undoAdjustment}
                  onChange={(event) => setUndoAdjustment(event.target.checked)}
                />{' '}
                Deshacer ese ajuste
              </label>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={!app.online || busy}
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
        )),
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
