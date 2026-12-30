import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { Modal } from './components.tsx';

/** AC-10: quien hizo la solicitud la retira. Queda «Retirada», sin efecto, y puede pedir la correcta. */
export function WithdrawButton({ requestId, label }: { requestId: string; label: string }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button
        className="button small secondary"
        disabled={!app.online}
        title={app.online ? undefined : 'Retirar requiere conexión.'}
        onClick={() => setOpen(true)}
      >
        Retirar
      </button>
      {open && (
        <Modal title="Retirar solicitud" onClose={() => setOpen(false)}>
          <p>
            <strong>{label}</strong>
          </p>
          <p>
            Queda como «Retirada» y no cambia nada: es como si no la hubieras pedido. Los administradores la
            ven tachada. Si te equivocaste, pide la correcta.
          </p>
          <div className="button-row">
            <button className="button secondary" disabled={busy} onClick={() => setOpen(false)}>
              Cancelar
            </button>
            <button
              className="button primary"
              disabled={busy || !app.online}
              onClick={async () => {
                setBusy(true);
                try {
                  const result = await app.run('withdraw_request', { requestId }, { onlineOnly: true });
                  app.toast(result.message);
                  setOpen(false);
                } catch (error) {
                  app.toast(error instanceof Error ? error.message : 'No se pudo retirar.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Retirar solicitud
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
