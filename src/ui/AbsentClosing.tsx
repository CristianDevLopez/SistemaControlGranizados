import { useState } from 'react';
import { absentClosingBlocker } from '../domain/absent-closing.ts';
import type { Profile, Shift, State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal } from './components.tsx';

/** Botón y ventana para que un admin cierre un turno cuyo cajero no está. */
export function AbsentClosingButton({ state, shift }: { state: State; shift: Shift }) {
  const app = useApp();
  const { actor, profiles } = app.data!;
  const [open, setOpen] = useState(false);
  if (shift.status !== 'open' || shift.absentClosing || shift.cashierId === actor.id) return null;
  const blocker = absentClosingBlocker(state, shift, actor.id);
  const cashier = profiles.find((profile) => profile.id === shift.cashierId)?.name ?? 'su cajero';
  return (
    <>
      <button className="button secondary" disabled={!app.online} onClick={() => setOpen(true)}>
        Cerrar en ausencia
      </button>
      {open && (
        <Modal title="Cerrar turno en ausencia" onClose={() => setOpen(false)}>
          <div className="modal-intro">
            <p>
              <strong>Úsalo</strong> cuando {cashier} no está y no va a volver a cerrar este turno.
            </p>
            <p>
              <strong>Qué pasa:</strong> el turno sigue a nombre de {cashier}, pero desde ahora solo tú
              manejas esa caja; {cashier} ya no puede vender ni cerrar. Las ventas quedan en pausa. Sigues el
              cierre normal desde tu usuario: «Cerrar y contar caja» y luego «Entrega de efectivo». Puede
              contar otra persona en el local y tú anotas los números. Si hay diferencias, otro administrador
              revisa el cierre.
            </p>
            <p>
              <strong>Si dejó de trabajar,</strong> desactiva también su usuario en Configuración → Equipo →
              Usuarios.
            </p>
          </div>
          {blocker ? (
            <>
              <p className="notice warning" role="alert">
                Este turno no se puede cerrar en ausencia. {blocker}
              </p>
              <div className="button-row">
                <button className="button primary" type="button" onClick={() => setOpen(false)}>
                  Entendido
                </button>
              </div>
            </>
          ) : (
            <FieldsForm
              fields={[
                { name: 'countedBy', label: 'Quién cuenta en el local', required: true },
                { name: 'notes', label: 'Motivo', type: 'textarea', required: true },
              ]}
              initial={{ countedBy: actor.name }}
              submit="Tomar el cierre"
              onCancel={() => setOpen(false)}
              onSubmit={async ({ countedBy, notes }) => {
                const result = await app.run(
                  'v4',
                  { action: 'absent_closing', shiftId: shift.id, countedBy, notes },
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

/** Aviso visible en el turno mientras se cierra en ausencia de su cajero. */
export function AbsentClosingNotice({ shift, profiles }: { shift: Shift; profiles: Profile[] }) {
  if (!shift.absentClosing) return null;
  const name = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? 'Un administrador';
  return (
    <p className="notice warning">
      Cierre en ausencia de {name(shift.cashierId)} · lo registra {name(shift.absentClosing.by)} · cuenta{' '}
      {shift.absentClosing.countedBy}. Motivo: {shift.absentClosing.notes}
    </p>
  );
}
