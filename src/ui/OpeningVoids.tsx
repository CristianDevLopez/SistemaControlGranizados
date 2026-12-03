import { pendingSince } from '../domain/requests.ts';
import { useState } from 'react';
import { inventoryOpenings } from '../domain/inventory.ts';
import {
  openingBlock,
  openingKind,
  openingName,
  openingVoidReasons,
  pendingOpeningVoid,
  findOpening,
  type Opening,
} from '../domain/opening-void.ts';
import type { Request } from '../domain/types.ts';
import { operatingShift } from '../domain/employee-view.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, FieldsForm, Modal, Panel, date } from './components.tsx';

export function OpeningVoidButton({ opening }: { opening: Opening }) {
  const app = useApp(),
    { state } = app.data!;
  const [open, setOpen] = useState(false),
    [reason, setReason] = useState<string>(openingVoidReasons[0]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const pending = pendingOpeningVoid(state, opening.id),
    blocked = openingBlock(state, opening);
  return (
    <>
      {!opening.voidedAt && (
        <button
          className="button small secondary"
          disabled={!!pending || !!blocked}
          title={blocked}
          onClick={() => setOpen(true)}
        >
          {pending ? 'Anulación pendiente' : 'Fue un error'}
        </button>
      )}
      {blocked && !opening.voidedAt && <small>{blocked}</small>}
      {open && (
        <Modal title="Solicitar anulación de apertura" onClose={() => setOpen(false)}>
          <p>
            {openingName(state, opening)} · {date(opening.openedAt)} · 1 unidad
          </p>
          <p>El inventario cambia cuando otro administrador aprueba la solicitud.</p>
          <form
            className="fields-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              setBusy(true);
              setError('');
              try {
                const result = await app.run('v4', {
                  action: 'request_opening_void',
                  kind: openingKind(opening),
                  openingId: opening.id,
                  reason,
                  notes: String(form.get('notes') ?? ''),
                });
                app.toast(result.message);
                setOpen(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <label className="field">
              Motivo
              <select aria-label="Motivo" value={reason} onChange={(e) => setReason(e.target.value)}>
                {openingVoidReasons.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            {reason === 'Otro' && (
              <label className="field">
                Nota
                <textarea name="notes" required maxLength={1500} />
              </label>
            )}
            {reason === 'Sabor o tamaño equivocado' && (
              <p className="notice info">Recuerda registrar aparte la apertura correcta.</p>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="button primary" disabled={busy}>
              {busy ? 'Enviando…' : 'Solicitar anulación'}
            </button>
          </form>
        </Modal>
      )}
    </>
  );
}

export function OpeningHistory({ shiftOnly = false }: { shiftOnly?: boolean }) {
  const { state, profiles } = useApp().data!;
  const shift = operatingShift(state);
  const list = shiftOnly ? (shift ? inventoryOpenings(state, shift) : []) : inventoryOpenings(state);
  const person = (id?: string) => profiles.find((p) => p.id === id)?.name ?? 'Responsable registrado';
  return (
    <Panel title={shiftOnly ? 'Aperturas de este turno' : 'Aperturas y anulaciones'}>
      {list.length ? (
        list.map((item) => {
          const pending = pendingOpeningVoid(state, item.id),
            voided = item.openingVoid;
          return (
            <div className="list-row" key={item.id}>
              <div>
                <strong>{item.article}</strong>
                <small>{date(item.openedAt)} · Cantidad: 1</small>
                <Badge tone={item.voidedAt ? 'orange' : pending ? 'orange' : 'green'}>
                  {item.voidedAt ? 'Anulada' : pending ? 'Anulación pendiente' : 'Registrada'}
                </Badge>
                {voided && (
                  <p>
                    {voided.reason}
                    {voided.notes ? ': ' + voided.notes : ''}
                    <br />
                    {voided.requestedBy && (
                      <>
                        Solicitó: {person(voided.requestedBy)} · {date(voided.requestedAt)}
                        <br />
                      </>
                    )}
                    Aprobó: {person(voided.approvedBy)} · {date(voided.approvedAt)}
                    {voided.countId && ' · Reconciliada por conteo'}
                  </p>
                )}
              </div>
              <OpeningVoidButton opening={item} />
            </div>
          );
        })
      ) : (
        <Empty title="Sin aperturas registradas" />
      )}
    </Panel>
  );
}

export function OpeningVoidReview({ request }: { request: Request }) {
  const app = useApp(),
    { state, actor, profiles } = app.data!;
  const [decision, setDecision] = useState<boolean>();
  if (!request.openingVoid) return null;
  const detail = request.openingVoid,
    opening = findOpening(state, detail.kind, detail.openingId);
  const blocked = opening ? openingBlock(state, opening) : 'Apertura no disponible.';
  return (
    <Panel title="Solicitud para anular apertura">
      <strong>{opening ? openingName(state, opening) : 'Apertura archivada'}</strong>
      {opening && <p>{date(opening.openedAt)} · Cantidad: 1</p>}
      <p>
        {detail.reason}
        {detail.notes ? ': ' + detail.notes : ''}
      </p>
      <p>
        Solicitó: {profiles.find((p) => p.id === request.by)?.name ?? 'Responsable registrado'} ·{' '}
        {(request.status === 'pending' && pendingSince(request.at)) || date(request.at)}
      </p>
      <p>
        {request.status === 'pending'
          ? 'Anulación pendiente'
          : request.status === 'approved'
            ? 'Aprobada'
            : 'Rechazada'}
      </p>
      {request.status === 'pending' && (
        <div className="button-row">
          <button
            className="button secondary"
            disabled={!app.online || request.by === actor.id}
            onClick={() => setDecision(false)}
          >
            Rechazar
          </button>
          <button
            className="button primary"
            disabled={!app.online || request.by === actor.id || !!blocked}
            title={blocked}
            onClick={() => setDecision(true)}
          >
            Aprobar…
          </button>
        </div>
      )}
      {request.status === 'pending' && blocked && <p>{blocked}</p>}
      {request.by === actor.id && request.status === 'pending' && (
        <p>Otro administrador debe revisar tu solicitud.</p>
      )}
      {decision !== undefined && (
        <Modal
          title={decision ? 'Aprobar anulación' : 'Rechazar solicitud'}
          onClose={() => setDecision(undefined)}
        >
          <p>
            {decision
              ? 'Se revertirá únicamente esta apertura y se conservará el historial.'
              : 'El inventario no cambia.'}
          </p>
          <FieldsForm
            fields={[{ name: 'notes', label: 'Nota de revisión', type: 'textarea' }]}
            submit={decision ? 'Aprobar anulación' : 'Rechazar solicitud'}
            onSubmit={async (values) => {
              const result = await app.run(
                'v4',
                { action: 'review_opening_void', requestId: request.id, approve: decision, ...values },
                { onlineOnly: true },
              );
              app.toast(result.message);
              setDecision(undefined);
            }}
          />
        </Modal>
      )}
    </Panel>
  );
}
