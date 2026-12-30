import { pendingSince } from '../domain/requests.ts';
import { withdrawBlock } from '../domain/withdraw-request.ts';
import { WithdrawButton } from './WithdrawButton.tsx';
import { useMemo, useState } from 'react';
import { inventoryOpenings } from '../domain/inventory.ts';
import { operatingDay, shiftBusinessDate } from '../domain/operating-day.ts';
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
          {pending ? 'Anulación pendiente' : 'Solicitar anulación'}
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

const openingKinds = { bag: 'Bolsa de líquido', package: 'Paquete de vasos', candy: 'Paquete de dulces' };
const openingStates = { valid: 'Válida', pending: 'Anulación pendiente', voided: 'Anulada' };

export function OpeningHistory({ shiftOnly = false }: { shiftOnly?: boolean }) {
  const { actor, state, profiles } = useApp().data!;
  const admin = actor.role === 'admin' && !shiftOnly;
  const ownShift = state.shifts.find((shift) => shift.status === 'open' && shift.cashierId === actor.id);
  const [filters, setFilters] = useState({ from: '', to: '', shift: '', kind: '', article: '', status: '' });
  const change = (key: keyof typeof filters, value: string) =>
    setFilters((previous) => ({ ...previous, [key]: value }));
  const list = useMemo(() => {
    const pendingByOpening = new Map(
      state.requests
        .filter((request) => request.status === 'pending' && request.openingVoid)
        .map((request) => [request.openingVoid!.openingId, request]),
    );
    return (admin ? inventoryOpenings(state) : ownShift ? inventoryOpenings(state, ownShift) : []).map(
      (item) => {
        const pending = pendingByOpening.get(item.id);
        const status = item.voidedAt ? 'voided' : pending ? 'pending' : 'valid';
        const day = item.shift
          ? shiftBusinessDate(state, item.shift)
          : (item.businessDate ?? operatingDay(state.settings[0], item.openedAt));
        const articleId = 'sizeId' in item ? item.sizeId : (item.candyLot?.presentationId ?? item.flavorId);
        return { item, status, pending, day, articleKey: item.openingKind + ':' + articleId } as const;
      },
    );
  }, [admin, ownShift, state]);
  const shifts = new Map(list.map(({ item }) => [item.shift?.id ?? 'none', item.shift]));
  const articles = new Map(
    list
      .filter(({ item }) => !filters.kind || item.openingKind === filters.kind)
      .map(({ item, articleKey }) => [articleKey, item.article]),
  );
  const from = filters.from;
  const to = filters.to || from;
  const filtered = list.filter(
    ({ item, status, day, articleKey }) =>
      (!from || day >= from) &&
      (!to || day <= to) &&
      (!filters.kind || item.openingKind === filters.kind) &&
      (!filters.article || filters.article === articleKey) &&
      (!filters.shift || filters.shift === (item.shift?.id ?? 'none')) &&
      (!filters.status || filters.status === status),
  );
  const people = new Map(profiles.map((profile) => [profile.id, profile.name]));
  const person = (id: string) => people.get(id) ?? 'Responsable registrado';
  const invalidRange = from && to && from > to;
  return (
    <Panel title={admin ? 'Aperturas y anulaciones' : 'Aperturas de este turno'}>
      {admin && (
        <>
          <div className="form-grid" role="group" aria-label="Filtros de aperturas">
            <label className="field">
              Fecha inicial (día operativo)
              <input type="date" value={from} onChange={(e) => change('from', e.target.value)} />
            </label>
            <label className="field">
              Fecha final (opcional)
              <input
                type="date"
                value={filters.to}
                min={from || undefined}
                onChange={(e) => change('to', e.target.value)}
              />
            </label>
            <label className="field">
              Turno
              <select
                aria-label="Turno"
                value={filters.shift}
                onChange={(e) => change('shift', e.target.value)}
              >
                <option value="">Todos los turnos</option>
                {[...shifts].map(([key, shift]) => (
                  <option key={key} value={key}>
                    {shift ? date(shift.openedAt ?? shift.requestedAt) : 'Sin turno vinculado'}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Tipo
              <select
                aria-label="Tipo"
                value={filters.kind}
                onChange={(e) => setFilters({ ...filters, kind: e.target.value, article: '' })}
              >
                <option value="">Todos los tipos</option>
                {Object.entries(openingKinds).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Artículo
              <select
                aria-label="Artículo"
                value={filters.article}
                onChange={(e) => change('article', e.target.value)}
              >
                <option value="">Todos los artículos</option>
                {[...articles]
                  .sort(([, a], [, b]) => a.localeCompare(b, 'es-CO'))
                  .map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              Estado
              <select
                aria-label="Estado"
                value={filters.status}
                onChange={(e) => change('status', e.target.value)}
              >
                <option value="">Todos los estados</option>
                {Object.entries(openingStates).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p>Deja la fecha final vacía para consultar solo el día inicial.</p>
        </>
      )}
      {invalidRange ? (
        <p className="form-error" role="alert">
          La fecha final debe ser igual o posterior a la inicial.
        </p>
      ) : filtered.length ? (
        filtered.map(({ item, status, pending }) => {
          const voided = item.openingVoid;
          return (
            <div className="list-row opening-history-row" key={item.id}>
              <div>
                <strong>{item.article}</strong>
                <small>{date(item.openedAt)} · Cantidad: 1</small>
                <Badge tone={status === 'valid' ? 'green' : 'orange'}>{openingStates[status]}</Badge>
                {(admin || voided || pending) && (
                  <details>
                    <summary>Ver detalle</summary>
                    {admin && (
                      <p>
                        Registró {person(item.by)} ·{' '}
                        {item.shift ? `Turno del ${date(item.shift.openedAt)}` : 'Sin turno vinculado'}
                      </p>
                    )}
                    {pending && (
                      <p>
                        {pending.openingVoid?.reason} {pending.openingVoid?.notes} · {date(pending.at)}
                        {admin && ` · Solicitó ${person(pending.by)}`}
                      </p>
                    )}
                    {voided && (
                      <>
                        <p>
                          {voided.reason} {voided.notes}
                        </p>
                        {voided.requestedAt && (
                          <p>
                            Solicitud · {date(voided.requestedAt)}
                            {admin && voided.requestedBy && ` · ${person(voided.requestedBy)}`}
                          </p>
                        )}
                        <p>
                          Aprobación · {date(voided.approvedAt)}
                          {admin && ` · ${person(voided.approvedBy)}`}
                          {voided.countId && ' · Reconciliada por conteo'}
                        </p>
                      </>
                    )}
                  </details>
                )}
              </div>
              <OpeningVoidButton opening={item} />
            </div>
          );
        })
      ) : (
        <Empty title={list.length ? 'Sin aperturas en este filtro' : 'Sin aperturas registradas'} />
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
            : request.withdrawnAt
              ? 'Retirada por quien la pidió'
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
        <>
          <p>Otro administrador debe revisar tu solicitud.</p>
          {!withdrawBlock(state, actor, request) && (
            <div className="button-row">
              <WithdrawButton requestId={request.id} label="Anular apertura" />
            </div>
          )}
        </>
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
