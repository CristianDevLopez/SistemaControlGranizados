import { useState } from 'react';
import { shiftCancelBlocker } from '../domain/cancel-shift.ts';
import type { Shift, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal } from './components.tsx';

/** Botón y ventana de «Anular turno». Explica cuándo se puede y, si no se puede, por qué. */
export function CancelShiftButton({
  state,
  shift,
  className = 'button secondary',
}: {
  state: State;
  shift: Shift;
  className?: string;
}) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  if (!['requested', 'open'].includes(shift.status) || shift.cancellation) return null;
  const blocker = shiftCancelBlocker(state, shift);
  return (
    <>
      <button className={className} disabled={!app.online} onClick={() => setOpen(true)}>
        Anular turno
      </button>
      {open && (
        <Modal title="Anular turno" onClose={() => setOpen(false)}>
          <div className="modal-intro cancel-shift-help">
            <p>
              <strong>Sirve</strong> cuando el turno se pidió o se abrió por error, o su cajero no va a
              trabajar, y todavía no tiene ventas, gastos ni movimientos de inventario. Sirve aunque ya tenga
              el conteo de apertura.
            </p>
            <p>
              <strong>Qué pasa:</strong> el turno queda anulado, como si nunca se hubiera abierto. Su conteo
              de apertura no cuenta. Queda guardado quién lo anuló, cuándo y por qué. Se puede pedir y
              autorizar otro turno de inmediato.
            </p>
            <p>
              <strong>No sirve</strong> si el turno ya tiene ventas, gastos o movimientos, si ya empezó el
              cierre o si hay un arqueo en curso. Ese turno se cierra con el conteo normal.
            </p>
          </div>
          {blocker ? (
            <>
              <p className="notice warning" role="alert">
                Este turno no se puede anular. {blocker}
              </p>
              <div className="button-row">
                <button className="button primary" type="button" onClick={() => setOpen(false)}>
                  Entendido
                </button>
              </div>
            </>
          ) : (
            <FieldsForm
              fields={[{ name: 'notes', label: 'Motivo', type: 'textarea', required: true }]}
              submit="Anular turno"
              onCancel={() => setOpen(false)}
              onSubmit={async ({ notes }) => {
                const result = await app.run(
                  'v4',
                  { action: 'cancel_shift', shiftId: shift.id, notes },
                  { onlineOnly: true },
                );
                app.toast(result.message);
                setOpen(false);
              }}
            />
          )}
        </Modal>
      )}
    </>
  );
}
