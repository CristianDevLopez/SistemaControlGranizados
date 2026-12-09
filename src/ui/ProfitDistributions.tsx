import { Fragment, useState } from 'react';
import {
  canClaimProfit,
  canResolveProfitClaim,
  isProfitLine,
  previousProfitPeriod,
  profitAmount,
  profitLocation,
  profitPeriodName,
  profitSettlements,
  profitSource,
  type ProfitLine,
} from '../domain/profit-distributions.ts';
import { colombiaMonth } from '../domain/engine.ts';
import { hasPermission } from '../domain/access.ts';
import type { Transfer } from '../domain/types.ts';
import { csv, downloadFile } from '../lib/export.ts';
import { moneyText, parseMoney } from '../lib/money.ts';
import { useApp } from '../lib/store.tsx';
import {
  Badge,
  date,
  Empty,
  FieldsForm,
  Modal,
  money,
  MoneyInput,
  Panel,
  type Field,
} from './components.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';

type ProfitAction = {
  title: string;
  action: 'approve' | 'cancel' | 'deliver' | 'claim' | 'resolve_claim';
  line: ProfitLine;
  cancelled?: boolean;
};

const titles = {
  approve: 'Aprobar reparto',
  cancel: 'Anular solicitud',
  deliver: 'Registrar entrega',
  claim: 'No me llegó',
  resolve_claim: 'Sí se entregó',
};

function profitTitle(line: ProfitLine) {
  return (
    (line.profitShare.returnsFunds ? 'Devolución de utilidades' : 'Reparto de utilidades') +
    ' · ' +
    profitPeriodName(line.profitShare.period)
  );
}

function shareStatus(line: ProfitLine) {
  if (line.status === 'confirmed' || line.status === 'in_transit')
    return line.profitShare.returnsFunds ? 'Devuelta · Listo' : 'Entregada · Listo';
  if (line.status === 'disputed') return 'Por revisar';
  if (line.status === 'cancelled') return 'Anulada';
  return line.profitShare.returnsFunds ? 'Por devolver' : 'Por entregar';
}

const deliveryFields: Field[] = [
  { name: 'evidenceId', label: 'Comprobante (opcional)', type: 'photo', requireUpload: true },
  { name: 'note', label: 'Nota (opcional)', type: 'textarea', maxLength: 1000 },
];

function useProfitContext() {
  const app = useApp();
  const { profiles, state } = app.data!;
  const name = (key: string) => profiles.find((person) => person.id === key)?.name ?? 'Usuario registrado';
  const location = (key: string) =>
    key.startsWith('cash:')
      ? 'Caja del turno'
      : (state.locations.find((item) => item.id === key)?.name ?? 'Cuenta del negocio');
  const run = async (action: string, payload: Record<string, unknown>) => {
    const result = await app.run('profit_distribution', { action, ...payload }, { onlineOnly: true });
    app.toast(result.message);
    return result;
  };
  return { app, name, location, run };
}

function ProfitRequestForm({ close, correction }: { close: () => void; correction?: ProfitLine }) {
  const { app, name, run } = useProfitContext();
  const { actor, profiles, state, serverAt } = app.data!;
  const partners = profiles.filter((person) =>
    correction
      ? person.id === correction.recipientId && person.active && person.role === 'admin'
      : person.active && person.role === 'admin' && !(person.id === actor.id && actor.superAdmin),
  );
  const active = state.shifts.find((shift) => shift.status === 'open');
  const sources = [
    ...(active ? ['cash:' + active.id] : []),
    ...state.locations.map((item) => item.id),
  ].flatMap((key) => {
    const source = profitSource(state, key);
    const custodian = profiles.find((person) => person.id === source?.custodianId && person.active);
    return source &&
      custodian &&
      (source.shift ? hasPermission(custodian, 'transfers') : custodian.role === 'admin')
      ? [source]
      : [];
  });
  const [period, setPeriod] = useState(
    correction?.profitShare.period ?? previousProfitPeriod(serverAt ?? new Date().toISOString()),
  );
  const [sourceId, setSourceId] = useState('');
  const [note, setNote] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [excluded, setExcluded] = useState<string[]>([]);
  const [equal, setEqual] = useState(false);
  const [equalTotal, setEqualTotal] = useState('');
  const [returnsFunds, setReturnsFunds] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = partners.filter((person) => !excluded.includes(person.id));
  const lines = selected
    .map(({ id: recipientId }) => ({ recipientId, amount: parseMoney(values[recipientId]) ?? 0 }))
    .filter(({ amount }) => amount > 0);
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  const source = sources.find((item) => item.id === sourceId);
  const over = !!source && !returnsFunds && total > source.balance;
  const equalAmount = parseMoney(equalTotal) ?? 0;

  return (
    <Modal title={correction ? 'Corregir entrega' : 'Repartir utilidades'} onClose={close}>
      <form
        className="fields-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setError('');
          setBusy(true);
          try {
            await run('request', {
              period,
              from: sourceId,
              lines,
              note,
              ...(correction ? { correctsId: correction.id, returnsFunds } : {}),
            });
            close();
          } catch (problem) {
            setError((problem as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <label className="field">
            Período
            <input
              type="month"
              required
              value={period}
              readOnly={!!correction}
              onChange={(event) => setPeriod(event.target.value)}
            />
          </label>
          {correction && (
            <label className="field">
              Corrección
              <select
                value={returnsFunds ? 'return' : 'extra'}
                onChange={(event) => setReturnsFunds(event.target.value === 'return')}
              >
                <option value="extra">Entregar un monto adicional</option>
                <option value="return">Registrar una devolución</option>
              </select>
            </label>
          )}
          <label className="field">
            {returnsFunds ? 'Cuenta o caja que recibe' : 'Origen'}
            <select required value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
              <option value="">Seleccionar…</option>
              {sources.map(({ id, name: label, balance, custodianId }) => (
                <option key={id} value={id}>
                  {label} · {money(balance)} · {custodianId === actor.id ? 'Tu custodia' : name(custodianId)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="page-stack">
          <legend>{correction ? 'Socio' : 'Socios'}</legend>
          {partners.map((partner) => (
            <div key={partner.id} className="form-grid">
              {!correction && (
                <label className="check-field">
                  <input
                    type="checkbox"
                    checked={!excluded.includes(partner.id)}
                    onChange={(event) =>
                      setExcluded(
                        event.target.checked
                          ? excluded.filter((key) => key !== partner.id)
                          : [...excluded, partner.id],
                      )
                    }
                  />
                  Incluir a {partner.name}
                </label>
              )}
              {!excluded.includes(partner.id) && (
                <label className="field">
                  {partner.name}
                  <MoneyInput
                    value={values[partner.id] ?? ''}
                    preview={false}
                    placeholder="0"
                    onChange={(value) => setValues({ ...values, [partner.id]: value })}
                  />
                </label>
              )}
            </div>
          ))}
          {!correction && (
            <div className="button-row">
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setEqual(!equal);
                  setEqualTotal(total ? moneyText(total) : '');
                }}
              >
                Partes iguales
              </button>
              {equal && (
                <>
                  <label className="field">
                    Total a repartir
                    <MoneyInput value={equalTotal} onChange={setEqualTotal} />
                  </label>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!selected.length || equalAmount < selected.length}
                    onClick={() => {
                      const share = Math.floor(equalAmount / selected.length);
                      const remainder = equalAmount % selected.length;
                      setValues(
                        Object.fromEntries(
                          selected.map(({ id }, index) => [
                            id,
                            moneyText(share + (index < remainder ? 1 : 0)),
                          ]),
                        ),
                      );
                      setEqual(false);
                    }}
                  >
                    Dividir total
                  </button>
                </>
              )}
            </div>
          )}
        </fieldset>
        <label className="field">
          {correction ? 'Motivo de la corrección' : 'Nota (opcional)'}
          <textarea
            maxLength={1000}
            required={!!correction}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <p>
          <strong>Total {money(total)}</strong>
        </p>
        {over && (
          <p role="alert" className="notice danger">
            El total supera el saldo del origen.
          </p>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="button-row">
          <button type="button" className="button secondary" onClick={close}>
            Cancelar
          </button>
          <button
            className="button primary"
            disabled={
              busy || !app.online || !period || !source || !total || over || (!!correction && !note.trim())
            }
          >
            {busy ? 'Guardando…' : 'Solicitar reparto'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ProfitMovements({
  transferId,
  account = '',
  hasOtherMovements = false,
  month = '',
  current = '',
  creating = false,
  closeCreation = () => {},
  reviewFilter,
  reviewIds,
}: {
  transferId?: string;
  account?: string;
  hasOtherMovements?: boolean;
  month?: string;
  current?: string;
  creating?: boolean;
  closeCreation?: () => void;
  reviewFilter?: 'pending' | 'all';
  reviewIds?: Set<string>;
}) {
  const { app, name, location, run } = useProfitContext();
  const { actor, state } = app.data!;
  const [operation, setOperation] = useState<ProfitAction>();
  const [detail, setDetail] = useState<ProfitLine>();
  const [correction, setCorrection] = useState<ProfitLine>();
  const grouped = new Map<string, ProfitLine[]>();
  for (const line of state.transfers.filter(isProfitLine)) {
    const group = grouped.get(line.profitShare.requestId) ?? [];
    group.push(line);
    grouped.set(line.profitShare.requestId, group);
  }
  const groups = [...grouped.values()]
    .filter((group) =>
      transferId
        ? group.some((line) => line.id === transferId)
        : reviewFilter
          ? group.some(
              (line) =>
                (!reviewIds || reviewIds.has(line.id)) &&
                (reviewFilter === 'all' || ['requested', 'disputed'].includes(line.status)),
            )
          : (!account ||
              (account === 'cash'
                ? profitLocation(group[0]).startsWith('cash:')
                : profitLocation(group[0]) === account)) &&
            group.some(
              (line) =>
                ((!!line.executedAt || !!line.cancellation || month !== current) &&
                  colombiaMonth(line.executedAt ?? line.cancellation?.at ?? line.at) === month) ||
                (month === current &&
                  (['requested', 'disputed'].includes(line.status) ||
                    canClaimProfit(state, line, actor.id, new Date().toISOString()))),
            ),
    )
    .sort((a, b) => b[0].at.localeCompare(a[0].at));
  const open = (action: keyof typeof titles, line: ProfitLine, title = titles[action]) =>
    setOperation({ action, title, line });
  const currentShift = state.shifts.find((row) => row.status === 'open');
  const paymentOptions = [
    ...(currentShift ? ['cash:' + currentShift.id] : []),
    ...state.locations.filter((item) => item.active).map((item) => item.id),
  ].flatMap((id) => {
    const source = profitSource(state, id);
    return source ? [{ value: source.id, label: source.name, custodianId: source.custodianId }] : [];
  });
  const claimButtons = (line: ProfitLine) => (
    <>
      {canClaimProfit(state, line, actor.id, new Date().toISOString()) && (
        <button
          type="button"
          className="button secondary small"
          disabled={!app.online}
          onClick={() => open('claim', line)}
        >
          No me llegó
        </button>
      )}
      {canResolveProfitClaim(line, actor.id) && (
        <>
          <button
            type="button"
            className="button secondary small"
            disabled={!app.online}
            onClick={() => open('resolve_claim', line)}
          >
            {line.profitShare.returnsFunds ? 'Sí se devolvió' : 'Sí se entregó'}
          </button>
          <button
            type="button"
            className="button secondary small"
            disabled={!app.online}
            onClick={() =>
              setOperation({
                action: 'resolve_claim',
                line,
                cancelled: true,
                title: line.profitShare.returnsFunds ? 'Anular devolución' : 'Anular entrega',
              })
            }
          >
            Anular
          </button>
        </>
      )}
    </>
  );
  const trace = (line: ProfitLine) => (
    <div>
      {line.executedAt && (
        <small>
          {line.profitShare.returnsFunds ? 'Registró la devolución' : 'Entregó'} {name(line.executedBy!)} ·{' '}
          {date(line.executedAt)}
        </small>
      )}
      {line.confirmedAt && line.confirmedBy !== line.executedBy && (
        <small>
          Confirmó {name(line.confirmedBy!)} · {date(line.confirmedAt)}
        </small>
      )}
      {line.profitShare.claim && (
        <p>
          Reclamo de {name(line.profitShare.claim.by)} · {date(line.profitShare.claim.at)} ·{' '}
          {line.profitShare.claim.notes}
        </p>
      )}
      {line.profitShare.claim?.resolution && (
        <p>
          {line.profitShare.claim.resolution.cancelled ? 'Anulada' : 'Confirmada'} por{' '}
          {name(line.profitShare.claim.resolution.by)}
          {' · '}
          {date(line.profitShare.claim.resolution.at)} · {line.profitShare.claim.resolution.notes}
        </p>
      )}
      {line.cancellation && (
        <small>
          Anuló {name(line.cancellation.by!)} · {date(line.cancellation.at)} · {line.cancellation.notes}
        </small>
      )}
      {line.profitShare.deliveryNote && <p>{line.profitShare.deliveryNote}</p>}
      {line.evidenceId && <EvidenceButton id={line.evidenceId} />}
    </div>
  );
  const votes = (line: ProfitLine) => (
    <>
      <small>
        Solicitó {name(line.by)} · {date(line.at)}
      </small>
      {line.profitShare.approvals.map((vote) => (
        <small key={vote.by}>
          Aprobó {name(vote.by)} · {date(vote.at)}
        </small>
      ))}
    </>
  );
  const selected = operation?.line;
  const operationGroup = selected ? (grouped.get(selected.profitShare.requestId) ?? []) : [];
  const settled = selected
    ? profitSettlements(state.transfers).filter(
        (line) => line.profitShare?.period === selected.profitShare.period,
      )
    : [];

  return (
    <>
      {!groups.length && !hasOtherMovements && <Empty title="Sin movimientos registrados" />}
      {groups.map((group) => {
        const first = group[0];
        const { approvals, requestId } = first.profitShare;
        const place = profitSource(state, profitLocation(first));
        const pending = group.some((line) => line.status === 'requested');
        const partial = group.some((line) => line.executedAt);
        const nextStep = (line: ProfitLine) => {
          if (line.status === 'confirmed' || line.status === 'in_transit') return 'Listo.';
          if (line.status === 'cancelled') return 'Anulada.';
          if (line.status === 'disputed') return 'Reclamo pendiente de otro administrador.';
          const remaining = 2 - approvals.length;
          if (remaining === 2) return 'Faltan 2 aprobaciones.';
          if (remaining === 1) return 'Falta 1 aprobación de otro admin.';
          if (!place?.custodianId) return 'La cuenta o caja de origen ya no está disponible.';
          const action = line.profitShare.returnsFunds
            ? 'registre la devolución a '
            : 'registre la entrega desde ';
          return (
            'Aprobado. Falta que ' +
            name(place.custodianId) +
            ' ' +
            action +
            location(profitLocation(line)) +
            '.'
          );
        };
        return (
          <section key={requestId} className="request-card">
            <h3>{profitTitle(first)}</h3>
            <p>
              {location(profitLocation(first))} · {money(group.reduce((sum, line) => sum + line.amount, 0))}
            </p>
            {first.notes && <p>{first.notes}</p>}
            {votes(first)}
            <p>{approvals.length} de 2 aprobaciones</p>
            {reviewIds && <small>Pendiente desde {date(first.at)}</small>}
            {[...new Set(group.map(nextStep))].map((step) => (
              <p key={step}>{step}</p>
            ))}
            <div className="button-row">
              {pending && approvals.length < 2 && !approvals.some(({ by }) => by === actor.id) && (
                <button
                  className="button small secondary"
                  disabled={!app.online}
                  onClick={() => open('approve', first)}
                >
                  Revisar y aprobar
                </button>
              )}
              {pending && !reviewIds && (
                <button
                  className="button small secondary"
                  disabled={!app.online}
                  onClick={() =>
                    open('cancel', first, partial ? 'Anular partes pendientes' : 'Anular solicitud')
                  }
                >
                  {partial ? 'Anular partes pendientes' : 'Anular solicitud'}
                </button>
              )}
            </div>
            <div className="table-wrap">
              <table aria-label={profitTitle(first)}>
                <thead>
                  <tr>
                    <th>Socio</th>
                    <th>Monto</th>
                    <th>Estado</th>
                    <th>Historial</th>
                    <th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {group
                    .filter((line) => !reviewIds || reviewIds.has(line.id))
                    .map((line) => (
                      <tr key={line.id}>
                        <td>{name(line.recipientId)}</td>
                        <td>{money(line.amount)}</td>
                        <td>
                          <Badge tone={line.status === 'confirmed' ? 'green' : 'orange'}>
                            {shareStatus(line)}
                          </Badge>
                          <small>{nextStep(line)}</small>
                        </td>
                        <td>{trace(line)}</td>
                        <td>
                          <div className="table-actions">
                            {line.status === 'requested' &&
                              approvals.length === 2 &&
                              (place?.custodianId === actor.id ||
                                (!!line.profitShare.replacesAttemptId &&
                                  paymentOptions.some((item) => item.custodianId === actor.id))) && (
                                <button
                                  className="button small secondary"
                                  disabled={!app.online}
                                  onClick={() =>
                                    open(
                                      'deliver',
                                      line,
                                      line.profitShare.returnsFunds
                                        ? 'Registrar devolución'
                                        : 'Registrar entrega',
                                    )
                                  }
                                >
                                  {line.profitShare.returnsFunds
                                    ? 'Registrar devolución'
                                    : 'Registrar entrega'}
                                </button>
                              )}
                            {claimButtons(line)}
                            {!transferId && (
                              <button className="button small secondary" onClick={() => setDetail(line)}>
                                Ver detalle
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
      {creating && <ProfitRequestForm close={closeCreation} />}
      {correction && <ProfitRequestForm correction={correction} close={() => setCorrection(undefined)} />}
      {detail && (
        <Modal
          title={profitTitle(detail) + ' · ' + name(detail.recipientId)}
          onClose={() => setDetail(undefined)}
        >
          <p>
            {location(profitLocation(detail))} · {name(detail.recipientId)} · {money(detail.amount)}
          </p>
          <p>{shareStatus(detail)}</p>
          {detail.notes && <p>{detail.notes}</p>}
          {votes(detail)}
          {trace(detail)}
          {claimButtons(detail)}
          {detail.status === 'confirmed' && detail.executedAt && !detail.profitShare.returnsFunds && (
            <button
              className="button secondary"
              disabled={!app.online}
              onClick={() => {
                setCorrection(detail);
                setDetail(undefined);
              }}
            >
              Corregir entrega
            </button>
          )}
        </Modal>
      )}
      {operation && selected && (
        <Modal title={operation.title} onClose={() => setOperation(undefined)}>
          <p>
            {profitTitle(selected)} · {location(profitLocation(selected))}
          </p>
          {operation.action === 'approve' && (
            <>
              <p>
                <strong>Total {money(operationGroup.reduce((sum, line) => sum + line.amount, 0))}</strong>
              </p>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Socio</th>
                      <th>Esta solicitud</th>
                      <th>Ya repartido en el período</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...new Set([...operationGroup, ...settled].map((line) => line.recipientId))].map(
                      (recipientId) => (
                        <tr key={recipientId}>
                          <td>{name(recipientId)}</td>
                          <td>
                            {money(
                              operationGroup
                                .filter((line) => line.recipientId === recipientId)
                                .reduce((sum, line) => sum + profitAmount(line), 0),
                            )}
                          </td>
                          <td>
                            {money(
                              settled
                                .filter((line) => line.recipientId === recipientId)
                                .reduce((sum, line) => sum + profitAmount(line), 0),
                            )}
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              </div>
              <p>Total ya repartido {money(settled.reduce((sum, line) => sum + profitAmount(line), 0))}</p>
            </>
          )}
          {['deliver', 'claim', 'resolve_claim'].includes(operation.action) && (
            <p>
              {name(selected.recipientId)} · {money(selected.amount)}
            </p>
          )}
          <FieldsForm
            key={operation.action}
            fields={
              operation.action === 'deliver'
                ? [
                    ...(selected.profitShare.replacesAttemptId
                      ? [
                          {
                            name: 'source',
                            label: 'Caja o cuenta del nuevo movimiento',
                            type: 'select' as const,
                            required: true,
                            options: paymentOptions.filter((item) => item.custodianId === actor.id),
                          },
                        ]
                      : []),
                    ...deliveryFields,
                  ]
                : operation.action === 'cancel' ||
                    operation.action === 'claim' ||
                    operation.action === 'resolve_claim'
                  ? [
                      ...(operation.cancelled
                        ? [
                            {
                              name: 'destination',
                              label: 'Caja o cuenta donde se registra el reverso',
                              type: 'select' as const,
                              required: true,
                              options: paymentOptions,
                            },
                          ]
                        : []),
                      { name: 'note', label: 'Motivo', type: 'textarea', required: true },
                    ]
                  : []
            }
            submit={operation.title}
            onCancel={() => setOperation(undefined)}
            onSubmit={async (values) => {
              await run(operation.action, {
                ...values,
                ...(operation.action === 'resolve_claim' && { cancelled: operation.cancelled === true }),
                requestId: selected.profitShare.requestId,
                transferId: selected.id,
              });
              setOperation(undefined);
            }}
          />
        </Modal>
      )}
    </>
  );
}

export function ProfitReport() {
  const { app, name, location } = useProfitContext();
  const { actor, profiles, state } = app.data!;
  const [expanded, setExpanded] = useState<string>();
  const settlements = profitSettlements(state.transfers);
  const groups = new Map<string, Transfer[]>();
  for (const transfer of settlements) {
    const period = transfer.profitShare?.period ?? '';
    const group = groups.get(period) ?? [];
    group.push(transfer);
    groups.set(period, group);
  }
  const partnerIds = [
    ...new Set([
      ...profiles
        .filter(
          (person) =>
            person.active && person.role === 'admin' && !(person.id === actor.id && actor.superAdmin),
        )
        .map(({ id }) => id),
      ...settlements.map(({ recipientId }) => recipientId),
    ]),
  ];
  const dateTime = (at?: string) =>
    at
      ? new Intl.DateTimeFormat('sv-SE', {
          timeZone: 'America/Bogota',
          dateStyle: 'short',
          timeStyle: 'medium',
        }).format(new Date(at))
      : '';
  const deliveryDate = (line: Transfer) =>
    line.executedAt ?? (line.profitShare ? undefined : (line.confirmedAt ?? line.at));
  const account = (line: Transfer) => location(isProfitLine(line) ? profitLocation(line) : line.from);
  const exportReport = () =>
    downloadFile(
      csv(
        settlements.map((line) => ({
          Período: profitPeriodName(line.profitShare?.period ?? ''),
          Socio: name(line.recipientId),
          Monto: profitAmount(line),
          Origen: account(line),
          'Fecha de entrega (Colombia)': dateTime(deliveryDate(line)),
          'Fecha de confirmación (Colombia)': dateTime(line.confirmedAt),
          Solicitud: line.profitShare?.requestId ?? line.id,
        })),
      ),
      'utilidades-por-socio.csv',
      'text/csv;charset=utf-8',
    );

  return (
    <Panel
      title="Utilidades por socio"
      action={
        !!settlements.length && (
          <button className="button secondary" onClick={exportReport}>
            Exportar CSV
          </button>
        )
      }
    >
      {groups.size ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Período</th>
                {partnerIds.map((key) => (
                  <th key={key}>{name(key)}</th>
                ))}
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {[...groups]
                .sort(([a], [b]) => b.localeCompare(a))
                .map(([period, lines]) => (
                  <Fragment key={period}>
                    <tr>
                      <th scope="row">
                        <button
                          className="button small secondary"
                          aria-expanded={expanded === period}
                          onClick={() => setExpanded(expanded === period ? undefined : period)}
                        >
                          {profitPeriodName(period)}
                        </button>
                      </th>
                      {partnerIds.map((key) => (
                        <td key={key}>
                          {money(
                            lines
                              .filter((line) => line.recipientId === key)
                              .reduce((sum, line) => sum + profitAmount(line), 0),
                          )}
                        </td>
                      ))}
                      <td>{money(lines.reduce((sum, line) => sum + profitAmount(line), 0))}</td>
                    </tr>
                    {expanded === period && (
                      <tr>
                        <td colSpan={partnerIds.length + 2}>
                          <ul>
                            {lines
                              .toSorted((a, b) =>
                                (deliveryDate(b) ?? '').localeCompare(deliveryDate(a) ?? ''),
                              )
                              .map((line) => (
                                <li key={line.id}>
                                  {name(line.recipientId)} · {money(profitAmount(line))} · {account(line)} ·{' '}
                                  {date(deliveryDate(line))}
                                  {line.evidenceId && <EvidenceButton id={line.evidenceId} />}
                                </li>
                              ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="Sin entregas de utilidades registradas" />
      )}
    </Panel>
  );
}

export function CashProfitDeliveries({ blocked }: { blocked: boolean }) {
  const { app, run } = useProfitContext();
  const [selectedId, setSelectedId] = useState<string>();
  const lines = app.data!.state.cashProfitShares ?? [];
  const selected = lines.find((line) => line.id === selectedId);
  if (!lines.length) return null;
  return (
    <Panel title="Reparto de utilidades">
      {lines.map((line) => (
        <div key={line.id} className="button-row">
          <span>
            {profitPeriodName(line.period)} · {line.recipientName ?? 'Socio'} · {money(line.amount)}
          </span>
          <button
            className="button secondary"
            disabled={blocked || !app.online}
            onClick={() => setSelectedId(line.id)}
          >
            {line.returnsFunds ? 'Registrar devolución' : 'Registrar entrega'}
          </button>
        </div>
      ))}
      {selected && (
        <Modal
          title={selected.returnsFunds ? 'Registrar devolución' : 'Registrar entrega'}
          onClose={() => setSelectedId(undefined)}
        >
          <p>
            {selected.recipientName} · {money(selected.amount)}
          </p>
          <FieldsForm
            fields={deliveryFields}
            onCancel={() => setSelectedId(undefined)}
            onSubmit={async (values) => {
              await run('deliver', { ...values, transferId: selected.id });
              setSelectedId(undefined);
            }}
          />
        </Modal>
      )}
    </Panel>
  );
}
