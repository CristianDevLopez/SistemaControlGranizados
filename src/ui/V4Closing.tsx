import { shiftOperatorId } from '../domain/access.ts';
import { purchaseAdjustedCount } from '../domain/expense-correction.ts';
import { closingHints, closingCupPackageHints, packageHintCorrections } from '../domain/closing-hints.ts';
import { EvidenceButton } from './EvidenceButton.tsx';
import { candyAdditions } from '../domain/additions.ts';
import { candies } from '../domain/v4-catalog.ts';
import { useState } from 'react';
import { ClosingCashExpenses } from './ExpenseApproval.tsx';
import { ClosingMerchandise } from './Merchandise.tsx';
import { inventoryCountedAfter } from '../domain/turn-correction.ts';
import { pendingCashExpenses } from '../domain/engine.ts';
import { articles } from '../domain/engine.ts';
import { closingProposal } from '../domain/v4-closing.ts';
import { servedCupLoss, unmeasuredServedComponents } from '../domain/v4-runtime.ts';
import { coverTurnShortage, currentMerma, lossOrigin, mermaDate } from '../domain/mermas.ts';
import { openLoss } from '../domain/loss-surplus.ts';
import { TurnCorrectionButton, TurnCorrectionSummary } from './TurnCorrection.tsx';
import { ShiftAuthorization } from './ShiftAuthorization.tsx';
import { canApproveTurnCorrection } from '../domain/turn-correction.ts';
import type { Command, Count } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, date, localDateTime, money, stateNames, utc, type Field } from './components.tsx';
import { parseMoney } from '../lib/money.ts';

export function V4Closing({
  count,
  initialPackageHints = [],
}: {
  count: Count;
  initialPackageHints?: string[];
}) {
  const app = useApp(),
    { state, actor, profiles } = app.data!,
    shift = state.shifts.find((s) => s.id === count.shiftId)!;
  const employee = state.counts.find((c) => c.id === shift.closingCountId) ?? count;
  const packageHints = closingCupPackageHints(state, shift, employee);
  const [corrections, setCorrections] = useState<Record<string, unknown>[]>(() =>
      packageHints
        .filter((hint) => initialPackageHints.includes(hint.sizeId))
        .flatMap((hint) => packageHintCorrections(hint, shift.closedAt ?? employee.at)),
    ),
    [items, setItems] = useState<Record<string, string>>({}),
    [cash, setCash] = useState(''),
    [notes, setNotes] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ kind: string; title: string; fields: Field[]; proposalId?: string }>();
  const [posteriorArticle, setPosteriorArticle] = useState('');
  const [posteriorDelta, setPosteriorDelta] = useState(0);
  const servedLoss =
    form?.kind === 'posterior' &&
    servedCupLoss(state, employee, posteriorArticle, -posteriorDelta, shift.closedAt ?? employee.at);
  const [recoverable, setRecoverable] = useState<Record<string, boolean>>({});
  const [previewId] = useState(() => crypto.randomUUID());
  const latest = shift.v4Reviews?.at(-1);
  const submitted = shift.status === 'closed' && !shift.closingArchive;
  const pendingExpenses = pendingCashExpenses(state, shift.id).length > 0;
  const names = new Map(articles(state).map((a) => [a.id, a.name]));
  const payload = {
    action: 'closing_proposal',
    shiftId: shift.id,
    corrections,
    notes: notes || 'Vista previa',
    items: Object.fromEntries(
      Object.entries(items)
        .filter(([, v]) => v !== '')
        .map(([id, v]) => [id, Number(v)]),
    ),
    ...(cash !== '' ? { cash: parseMoney(cash) } : {}),
  };
  let proposed = latest?.status !== 'rejected' ? latest?.count : undefined;
  let previewError = '';
  if (!proposed && submitted && actor.id !== shift.cashierId) {
    try {
      const copy = structuredClone(state);
      const command: Command = {
        id: previewId,
        branchId: actor.branchId,
        type: 'v4',
        actorId: actor.id,
        deviceId: actor.deviceId,
        at: new Date().toISOString(),
        sequence: 1,
        configVersion: state.settings[0].version,
        payload,
      };
      closingProposal({ state: copy, command, actor: { ...actor, online: true }, at: command.at });
      proposed = copy.shifts.find((s) => s.id === shift.id)?.v4Reviews?.at(-1)?.count;
    } catch (e) {
      previewError = (e as Error).message;
    }
  }
  const cashCorrection = shift.cashCorrections?.at(-1);
  const baseDisplay = purchaseAdjustedCount(state, proposed ?? employee);
  const display =
    cashCorrection && cashCorrection.at > (latest?.at ?? employee.at)
      ? { ...baseDisplay, expectedCash: cashCorrection.expected, difference: cashCorrection.difference }
      : baseDisplay;
  const shortages = Object.entries({ ...display.differences, cash: display.difference ?? 0 }).filter(
    ([, delta]) => delta < 0,
  );
  const posteriorDeductions = servedLoss
    ? unmeasuredServedComponents(state, employee, servedLoss.components, shift.closedAt ?? employee.at)
    : {};
  const attempts = (shift.blindClosing?.countIds ?? []).flatMap((id) => {
    const count = state.counts.find((item) => item.id === id && !item.revisesId);
    return count ? [count] : [];
  });
  const first =
    attempts[0] ??
    state.counts.find(
      (c) => c.shiftId === shift.id && c.kind === 'closing' && c.blindAttempt === 1 && !c.revisesId,
    ) ??
    employee;
  const second = attempts[1];
  const unchangedMatch =
    !display.difference &&
    Object.values(display.differences ?? {}).every((n) => n === 0) &&
    Object.values(display.paymentDifferences ?? {}).every((n) => n === 0) &&
    corrections.every((c) => c.kind === 'note') &&
    Object.entries(items).every(([key, value]) => value === '' || Number(value) === employee.items[key]) &&
    (cash === '' || parseMoney(cash) === employee.cash);
  const matched = (c: Count) => !c.difference && Object.values(c.differences ?? {}).every((n) => n === 0);
  const correctionLabels: Record<string, string> = {
    opening_add: 'Apertura agregada en el cierre',
    opening_remove: 'Apertura retirada',
    opening_move: 'Apertura trasladada',
    sale_add: 'Venta agregada en el cierre',
    sale_void: 'Venta anulada',
    sale_change: 'Tamaño o sabor corregido',
    payment: 'Medio de pago corregido',
    note: 'Nota del administrador',
  };
  const fieldNote: Field = { name: 'notes', label: 'Motivo', type: 'textarea', required: true };
  const action = (kind: string, title: string, fields: Field[]) => {
    setPosteriorArticle('');
    setPosteriorDelta(0);
    setForm({
      kind,
      title,
      fields: [...fields, fieldNote],
      proposalId: kind === 'reject' ? latest?.id : undefined,
    });
  };
  const [posteriorPackageHints, setPosteriorPackageHints] = useState<string[]>([]);
  const orderOptions = state.orders
    .filter((o) => o.shiftId === shift.id && o.status === 'paid')
    .map((o) => ({ value: o.id, label: '#' + o.number + ' · ' + money(o.total) }));
  const paymentFields: Field[] = [
    {
      name: 'method',
      label: 'Medio de pago',
      type: 'select',
      value: 'cash',
      options: [
        { value: 'cash', label: 'Efectivo' },
        { value: 'transfer', label: 'Transferencia' },
      ],
    },
    {
      name: 'accountId',
      label: 'Cuenta de la transferencia',
      type: 'select',
      options: state.locations
        .filter((l) => l.active && l.type === 'bank')
        .map((l) => ({ value: l.id, label: l.name })),
    },
    { name: 'verified', label: 'Verifiqué el ingreso en la cuenta', type: 'checkbox' },
  ];
  const pending = latest?.status === 'pending',
    editable =
      submitted &&
      shift.closingReview?.status !== 'approved' &&
      (!latest || latest.status === 'rejected') &&
      actor.id !== shift.cashierId;
  const submit = async (adjust: boolean) => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run('v4', {
        ...payload,
        notes,
        adjust,
        recoverable: Object.fromEntries(
          shortages.map(([article]) => [article, recoverable[article] !== false]),
        ),
        expectedPreview: { cash: display.expectedCash, items: display.expectedItems },
      });
      setCorrections([]);
      setItems({});
      setCash('');
      setRecoverable({});
      app.toast(result.message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fields-form">
      <ShiftAuthorization shift={shift} />
      {submitted && shift.closingReview?.status !== 'approved' && <ClosingMerchandise count={employee} />}
      {submitted && shift.closingReview?.status !== 'approved' && <ClosingCashExpenses shiftId={shift.id} />}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {shift.closingArchive ? (
        <p className="notice info">Este cierre está archivado y no admite nuevos ajustes.</p>
      ) : !submitted ? (
        <p className="notice info">
          Falta enviar el cierre. El cajero debe confirmar la entrega de efectivo en Turno y caja.
        </p>
      ) : (
        shiftOperatorId(shift) === actor.id && (
          <p className="notice warning">Otro administrador debe confirmar tu cierre.</p>
        )
      )}
      <p className="notice info">
        {matched(first)
          ? 'Cuadró en el primer conteo'
          : second && matched(second)
            ? 'Cuadró en el segundo conteo'
            : 'No cuadró'}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Artículo</th>
              <th>
                Primer conteo (a ciegas)<small>{date(first.at)}</small>
              </th>
              <th>
                Segundo conteo<small>{second && date(second.at)}</small>
              </th>
              <th>Debería haber</th>
              <th>Conteo del admin</th>
              <th>Diferencia</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>Efectivo</th>
              <td>{first.cash === undefined ? 'Sin dato' : money(first.cash)}</td>
              <td>
                {second?.cash === undefined ? '—' : money(second.cash)}
                {second && second.cash !== first.cash && (
                  <small>Cambio {money((second.cash ?? 0) - (first.cash ?? 0))}</small>
                )}
              </td>
              <td>{money(display.expectedCash ?? 0)}</td>
              <td>
                {editable ? (
                  <input
                    aria-label="Conteo del admin · Efectivo"
                    value={cash}
                    placeholder={String(employee.cash ?? 0)}
                    onChange={(e) => setCash(e.target.value)}
                  />
                ) : (
                  money(display.cash ?? 0)
                )}
              </td>
              <td>{money(display.difference ?? 0)}</td>
            </tr>
            {Object.entries(employee.items).map(([id, n]) => (
              <tr key={id}>
                <th>{names.get(id) ?? id}</th>
                <td>{first.items[id] ?? 'Sin dato'}</td>
                <td>
                  {second?.items[id] ?? '—'}
                  {second && second.items[id] !== first.items[id] && (
                    <small>Cambio {second.items[id] - (first.items[id] ?? 0)}</small>
                  )}
                </td>
                <td>{display.expectedItems?.[id] ?? 0}</td>
                <td>
                  {editable ? (
                    <input
                      type="number"
                      min="0"
                      step="0.001"
                      aria-label={'Conteo del admin · ' + (names.get(id) ?? id)}
                      value={items[id] ?? ''}
                      placeholder={String(n)}
                      onChange={(e) => setItems((current) => ({ ...current, [id]: e.target.value }))}
                    />
                  ) : (
                    display.items[id]
                  )}
                </td>
                <td>{display.differences?.[id] ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editable && (
        <>
          <div className="button-row">
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('opening_add', 'Agregar apertura olvidada', [
                  {
                    name: 'article',
                    label: 'Artículo cerrado',
                    type: 'select',
                    required: true,
                    options: articles(state)
                      .filter(
                        (a) =>
                          a.id.startsWith('package:') ||
                          a.id.startsWith('sealed_bag:') ||
                          a.id.startsWith('candy_pack:') ||
                          (a.id.startsWith('supply:') && !candies(state).some((c) => c.id === a.id)),
                      )
                      .map((a) => ({ value: a.id, label: a.name })),
                  },
                  {
                    name: 'at',
                    label: 'Hora dentro del turno',
                    type: 'datetime-local',
                    required: true,
                    value: localDateTime(new Date(shift.closedAt ?? employee.at)),
                  },
                ])
              }
            >
              Agregar apertura
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('opening_remove', 'Quitar apertura', [
                  {
                    name: 'openingId',
                    label: 'Apertura',
                    type: 'select',
                    required: true,
                    options: [
                      ...state.packages.map((p) => ({
                        ...p,
                        label: 'Paquete ' + state.sizes.find((s) => s.id === p.sizeId)?.name,
                      })),
                      ...state.bags.map((b) => ({
                        ...b,
                        label: 'Bolsa ' + state.flavors.find((f) => f.id === b.flavorId)?.name,
                      })),
                    ]
                      .filter((o) => o.shiftId === shift.id && !o.voidedAt)
                      .map((o) => ({ value: o.id, label: o.label + ' · ' + date(o.openedAt) })),
                  },
                ])
              }
            >
              Quitar apertura
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('opening_move', 'Mover apertura de turno', [
                  {
                    name: 'openingId',
                    label: 'Apertura',
                    type: 'select',
                    required: true,
                    options: [...state.packages, ...state.bags]
                      .filter((o) => o.shiftId === shift.id && !o.voidedAt)
                      .map((o) => ({ value: o.id, label: date(o.openedAt) + ' · ' + o.id.slice(0, 8) })),
                  },
                  {
                    name: 'targetShiftId',
                    label: 'Turno de destino',
                    type: 'select',
                    required: true,
                    options: state.shifts
                      .filter((s) => s.id !== shift.id)
                      .map((s) => ({ value: s.id, label: date(s.openedAt ?? s.requestedAt) })),
                  },
                  { name: 'at', label: 'Hora en destino', type: 'datetime-local', required: true },
                ])
              }
            >
              Mover apertura
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('sale_add', 'Agregar venta sin registrar', [
                  {
                    name: 'sizeId',
                    label: 'Tamaño',
                    type: 'select',
                    required: true,
                    options: state.sizes.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name })),
                  },
                  { name: 'alcohol', label: 'Con licor', type: 'checkbox' },
                  {
                    name: 'flavorId',
                    label: 'Sabor',
                    type: 'select',
                    required: true,
                    value: 'bomba',
                    options: [
                      { value: 'bomba', label: 'Bomba' },
                      ...state.flavors.filter((f) => f.active).map((f) => ({ value: f.id, label: f.name })),
                    ],
                  },
                  ...candyAdditions.map((a) => ({
                    name: 'addition:' + a.id,
                    label: 'Adiciones · ' + a.name,
                    type: 'number' as const,
                    min: 0,
                    value: 0,
                  })),
                  ...paymentFields,
                ])
              }
            >
              Agregar venta
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('sale_void', 'Anular venta de más', [
                  { name: 'orderId', label: 'Venta', type: 'select', required: true, options: orderOptions },
                ])
              }
            >
              Anular venta
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('sale_change', 'Cambiar tamaño o sabor', [
                  {
                    name: 'lineId',
                    label: 'Producto registrado',
                    type: 'select',
                    required: true,
                    options: state.orders
                      .filter((o) => o.shiftId === shift.id && o.status === 'paid')
                      .flatMap((o) =>
                        o.lines.map((l) => ({
                          value: l.id,
                          label:
                            '#' +
                            o.number +
                            ' · ' +
                            state.sizes.find((s) => s.id === l.sizeId)?.name +
                            ' · ' +
                            l.quantity +
                            ' unidades',
                        })),
                      ),
                  },
                  {
                    name: 'sizeId',
                    label: 'Tamaño correcto',
                    type: 'select',
                    required: true,
                    options: state.sizes.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name })),
                  },
                  {
                    name: 'flavorIds',
                    label: 'Sabores correctos (vacío conserva la mezcla)',
                    type: 'multiselect',
                    options: state.flavors
                      .filter((f) => f.active)
                      .map((f) => ({ value: f.id, label: f.name })),
                  },
                  {
                    name: 'unitPrice',
                    label: 'Valor unitario correcto (opcional, obligatorio con promoción)',
                    type: 'money',
                    min: 0,
                  },
                  ...paymentFields,
                ])
              }
            >
              Cambiar tamaño o sabor
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                action('payment', 'Cambiar medio de pago', [
                  { name: 'orderId', label: 'Venta', type: 'select', required: true, options: orderOptions },
                  ...paymentFields,
                ])
              }
            >
              Cambiar medio de pago
            </button>
          </div>
          {packageHints
            .filter(
              (hint) =>
                !corrections.some(
                  (item) => item.kind === 'opening_add' && item.article === 'package:' + hint.sizeId,
                ),
            )
            .map((hint) => (
              <p className="notice info" key={hint.sizeId}>
                {hint.label}{' '}
                <button
                  className="text-button"
                  onClick={() =>
                    setCorrections((c) => [
                      ...c,
                      ...packageHintCorrections(hint, shift.closedAt ?? employee.at),
                    ])
                  }
                >
                  Agregar apertura
                </button>
              </p>
            ))}
          {(employee.difference ?? 0) > 0 &&
            state.sizes
              .filter(
                (s) => employee.differences?.['cup:' + s.id] === -1 && s.alcoholPrice === employee.difference,
              )
              .map((s) => (
                <p className="notice info" key={s.id}>
                  Sobran {money(employee.difference!)} y falta 1 vaso de {s.name}.{' '}
                  <button
                    className="text-button"
                    onClick={() =>
                      setCorrections((c) => [
                        ...c,
                        {
                          kind: 'sale_add',
                          sizeId: s.id,
                          alcohol: true,
                          flavorId: 'bomba',
                          method: 'cash',
                          notes: 'Venta sin registrar detectada en el cierre',
                        },
                      ])
                    }
                  >
                    Agregar venta Bomba
                  </button>
                </p>
              ))}
          {closingHints(state, shift.id, employee).map((hint, index) => (
            <p className="notice info" key={index}>
              {hint.label}{' '}
              <button
                className="text-button"
                onClick={() => {
                  if (hint.correction.kind === 'payment')
                    action('payment', 'Verificar el medio de pago', [
                      {
                        name: 'orderId',
                        label: 'Venta',
                        type: 'select',
                        required: true,
                        value: hint.correction.orderId as string,
                        options: orderOptions,
                      },
                      ...paymentFields.map((field) => ({
                        ...field,
                        value: hint.correction[field.name] as string | boolean | undefined,
                        required:
                          field.name === 'verified' && hint.correction.method === 'transfer'
                            ? true
                            : field.required,
                      })),
                    ]);
                  else setCorrections((list) => [...list, hint.correction]);
                }}
              >
                Preparar corrección
              </button>
            </p>
          ))}
          {corrections.map((c, i) => (
            <div className="list-row" key={i}>
              <span>
                {correctionLabels[String(c.kind)] ?? 'Corrección'} · {String(c.notes)}
              </span>
              <button
                className="text-button"
                onClick={() => setCorrections((list) => list.filter((_, n) => n !== i))}
              >
                Quitar
              </button>
            </div>
          ))}
          {shortages.map(([article]) => (
            <label className="field" key={'recoverable:' + article}>
              ¿Se puede recuperar el faltante de {names.get(article) ?? 'efectivo'}?
              <select
                value={recoverable[article] === false ? 'no' : 'yes'}
                onChange={(event) => {
                  const value = event.target.value === 'yes';
                  setRecoverable((current) => ({ ...current, [article]: value }));
                }}
              >
                <option value="yes">Sí</option>
                <option value="no">No se puede recuperar</option>
              </select>
            </label>
          ))}
          <label className="field">
            Nota del admin
            <textarea maxLength={1500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          {previewError && <p className="form-error">{previewError}</p>}
          <div className="button-row">
            <button
              className="button primary"
              disabled={busy || pendingExpenses || !notes.trim() || !!previewError}
              onClick={() => void submit(true)}
            >
              {unchangedMatch ? 'Confirmar' : 'Confirmar y ajustar inventario'}
            </button>
            {!unchangedMatch && (
              <button
                className="button secondary"
                disabled={busy || pendingExpenses || !notes.trim() || !!previewError}
                onClick={() => void submit(false)}
              >
                Confirmar sin ajustar inventario
              </button>
            )}
          </div>
          <p>
            Sin ajustar inventario, las diferencias de inventario quedan por verificar en el próximo arqueo de
            apertura. El faltante de efectivo se registra de una vez.
          </p>
          {[
            [
              'Agregar apertura',
              'Descuenta el paquete cerrado y registra su contenido abierto. Requiere otro administrador.',
            ],
            ['Quitar apertura', 'Revierte el paquete y su contenido. Requiere otro administrador.'],
            ['Mover apertura', 'Atribuye el registro al turno y hora elegidos. Requiere otro administrador.'],
            [
              'Agregar venta',
              'Registra el cobro y consume vaso, líquido, receta y adiciones. Requiere otro administrador.',
            ],
            ['Anular venta', 'Devuelve los componentes y revierte el pago. Requiere otro administrador.'],
            [
              'Cambiar tamaño o sabor',
              'Corrige los componentes servidos y la diferencia de precio. Requiere otro administrador.',
            ],
            [
              'Cambiar medio de pago',
              'Corrige la cuenta que recibió el cobro y el efectivo esperado. Verifica primero el ingreso. Requiere otro administrador.',
            ],
          ].map(([label, text]) => (
            <p key={label}>
              <strong>{label}</strong> · {text}
            </p>
          ))}
        </>
      )}
      {submitted &&
        !pending &&
        shift.closingReview?.status === 'approved' &&
        actor.id !== shift.cashierId && (
          <button
            className="button secondary"
            onClick={() => {
              setPosteriorPackageHints([]);
              action('posterior', 'Revisión posterior del turno', [
                {
                  name: 'article',
                  label: 'Artículo o efectivo',
                  type: 'select',
                  required: true,
                  options: [
                    { value: 'cash', label: 'Efectivo' },
                    ...articles(state).map((a) => ({ value: a.id, label: a.name })),
                  ],
                },
                {
                  name: 'delta',
                  label: 'Diferencia encontrada (negativo si falta, positivo si sobra)',
                  type: 'number',
                  step: '.01',
                  required: true,
                },
                { name: 'evidenceNotes', label: 'Prueba o nota de las cámaras', type: 'textarea' },
                { name: 'evidenceId', label: 'Foto de prueba', type: 'photo' },
                {
                  name: 'adjustToday',
                  label:
                    'Ajustar el inventario de hoy porque el hallazgo aún no se ha reflejado en otro conteo',
                  type: 'checkbox',
                },
                {
                  name: 'mermaId',
                  label: 'Merma que concilia este sobrante (opcional)',
                  type: 'select',
                  options: [],
                },
              ]);
            }}
          >
            Registrar revisión posterior
          </button>
        )}
      <TurnCorrectionButton shift={shift} />
      {latest?.posterior && !latest.turnCorrection && (
        <div className="notice info">
          <p>Revisión posterior · {latest.evidenceNotes}</p>
          {latest.evidenceId && <EvidenceButton id={latest.evidenceId} />}
          {Object.entries(latest.findings ?? {}).map(([id, n]) => (
            <p key={id}>
              {names.get(id) ?? 'Efectivo'} · {n}
            </p>
          ))}
          <strong>Qué pasa al aprobar</strong>
          {Object.entries(latest.findings ?? {}).flatMap(([article, delta]) => {
            const cutoff = shift.closedAt ?? latest.count.at;
            const served = servedCupLoss(state, latest.count, article, -delta, cutoff);
            const deducted = unmeasuredServedComponents(
              state,
              latest.count,
              served?.components ?? {},
              cutoff,
            );
            return [
              ...(latest.adjustToday && article !== 'cash' && !inventoryCountedAfter(state, article, cutoff)
                ? [
                    <p key={article}>
                      Inventario · {names.get(article) ?? article} · {delta}
                    </p>,
                  ]
                : []),
              ...Object.entries(served?.components ?? {}).map(([component, amount]) => (
                <p key={article + component}>
                  {names.get(component) ?? component} ·{' '}
                  {deducted[component]
                    ? `Sale ${amount.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`
                    : 'Ya contado'}
                </p>
              )),
            ];
          })}
        </div>
      )}
      {pending && (
        <div className="notice warning">
          Propuesta v{latest.version} de {profiles.find((p) => p.id === latest.by)?.name}. Pendiente de otro
          administrador.
          {latest.turnCorrection && <TurnCorrectionSummary proposal={latest} />}
          {submitted && canApproveTurnCorrection(state, shift, latest, actor.id) && (
            <>
              {pendingExpenses && shift.closingReview?.status !== 'approved' ? (
                <p>Resuelve los gastos en efectivo pendientes antes de aprobar el cierre.</p>
              ) : (
                <FieldsForm
                  key={latest.id}
                  fields={[fieldNote]}
                  submit="Aprobar propuesta"
                  onSubmit={async (values) => {
                    const result = await app.run('v4', {
                      action: 'closing_resolve',
                      shiftId: shift.id,
                      proposalId: latest.id,
                      approve: true,
                      ...values,
                    });
                    app.toast(result.message);
                  }}
                />
              )}
              <button
                type="button"
                className="button secondary"
                onClick={() => action('reject', 'Rechazar propuesta', [])}
              >
                Rechazar con motivo
              </button>
            </>
          )}
        </div>
      )}
      {shift.v4Reviews?.map((v) => (
        <details key={v.id}>
          <summary>
            Versión {v.version} · {stateNames[v.status]} · {date(v.at)}
          </summary>
          <p>
            {v.notes} · {profiles.find((p) => p.id === v.by)?.name}
          </p>
          <p>
            {v.reviewNotes} · {v.reviewedAt && date(v.reviewedAt)}
          </p>
          <p>
            Merma de efectivo antes {money(Math.min(0, employee.difference ?? 0))} · después{' '}
            {money(Math.min(0, v.count.difference ?? 0))}
          </p>
          {v.corrections.map((c, i) => (
            <p key={i}>
              {correctionLabels[String(c.kind)] ?? 'Corrección'} · {String(c.notes)}
            </p>
          ))}
          {v.turnCorrection && <TurnCorrectionSummary proposal={v} />}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Inventario</th>
                  <th>Antes</th>
                  <th>Después</th>
                  <th>Diferencia</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(v.expected.items).map(([id, value]) => (
                  <tr key={id}>
                    <th>{names.get(id) ?? employee.itemLabels?.[id] ?? id}</th>
                    <td>{employee.expectedItems?.[id] ?? 'Sin dato'}</td>
                    <td>{value}</td>
                    <td>{value - (employee.expectedItems?.[id] ?? value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
      {form && (
        <Modal title={form.title} onClose={() => setForm(undefined)}>
          <FieldsForm
            fields={form.fields
              .filter((f) => f.name !== 'mermaId' || posteriorDelta > 0)
              .map((f) => {
                if (form.kind !== 'posterior') return f;
                if (f.name === 'mermaId')
                  return {
                    ...f,
                    options: state.requests
                      .filter(
                        (r) => r.merma?.article === posteriorArticle && openLoss(r) && currentMerma(state, r),
                      )
                      .map((r) => ({
                        value: r.id,
                        label: `${lossOrigin(r.merma!)} · ${names.get(posteriorArticle) ?? 'Efectivo'} · ${date(mermaDate(state, r))} · ${posteriorArticle === 'cash' ? money(r.merma!.quantity) : `${r.merma!.quantity} unidades`}`,
                      })),
                  };
                const required =
                  ['article', 'delta'].includes(f.name) && posteriorPackageHints.length > 0
                    ? !!posteriorArticle && f.name === 'delta'
                    : f.required;
                return f.name === 'delta' && posteriorArticle === 'cash'
                  ? { ...f, required, type: 'money', allowNegative: true }
                  : { ...f, required };
              })}
            onValuesChange={(v) => {
              setPosteriorArticle(v.article ?? '');
              setPosteriorDelta(Number(v.delta) || 0);
            }}
            onSubmit={async (values) => {
              if (form.kind === 'posterior')
                await app.run('v4', {
                  action: 'closing_postreview',
                  shiftId: shift.id,
                  ...values,
                  findings:
                    values.article && values.delta ? { [String(values.article)]: Number(values.delta) } : {},
                  reconcileTo:
                    posteriorDelta > 0 &&
                    state.requests.some((r) => r.id === values.mermaId && r.merma?.article === values.article)
                      ? { [String(values.article)]: values.mermaId }
                      : {},
                  ...(posteriorPackageHints.length > 0 && { packageHintIds: posteriorPackageHints }),
                });
              else if (form.kind === 'reject')
                await app.run('v4', {
                  action: 'closing_resolve',
                  shiftId: shift.id,
                  proposalId: form.proposalId,
                  approve: false,
                  ...values,
                });
              else
                setCorrections((list) => [
                  ...list,
                  {
                    ...values,
                    kind: form.kind,
                    ...(form.kind === 'sale_add'
                      ? {
                          additions: candyAdditions
                            .filter((a) => Number(values['addition:' + a.id]) > 0)
                            .map((a) => ({ id: a.id, quantity: Number(values['addition:' + a.id]) })),
                        }
                      : {}),
                    ...(values.at ? { at: utc(values.at) } : {}),
                  },
                ]);
              setForm(undefined);
            }}
          >
            {form.kind === 'posterior' &&
              actor.role === 'admin' &&
              packageHints.map((hint) => (
                <p className="notice info" key={hint.sizeId}>
                  {hint.label}{' '}
                  <button
                    type="button"
                    className="text-button"
                    aria-pressed={posteriorPackageHints.includes(hint.sizeId)}
                    onClick={() =>
                      setPosteriorPackageHints((items) =>
                        items.includes(hint.sizeId)
                          ? items.filter((id) => id !== hint.sizeId)
                          : [...items, hint.sizeId],
                      )
                    }
                  >
                    {posteriorPackageHints.includes(hint.sizeId) ? 'Quitar apertura' : 'Agregar apertura'}
                  </button>
                </p>
              ))}
            {servedLoss && (
              <p className="notice info">
                Pérdida de {-posteriorDelta} {posteriorDelta === -1 ? 'vaso servido' : 'vasos servidos'} de{' '}
                {servedLoss.size.name} con licor · costo {money(servedLoss.unitCost * -posteriorDelta)} ·
                venta {money(servedLoss.saleValue * -posteriorDelta)}.
                {Object.entries(servedLoss.components).map(([article, amount]) => (
                  <span key={article} className="loss-preview-line">
                    {posteriorDeductions[article]
                      ? `Se descuentan ${amount.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`
                      : 'Ya contado'}{' '}
                    · {names.get(article) ?? article}
                  </span>
                ))}
              </p>
            )}
            {form.kind === 'posterior' &&
              packageHints
                .filter(
                  (hint) =>
                    posteriorPackageHints.includes(hint.sizeId) &&
                    hint.residualCups < 0 &&
                    (posteriorArticle !== 'cup:' + hint.sizeId || !posteriorDelta),
                )
                .map((hint) => {
                  const article = 'cup:' + hint.sizeId;
                  const quantity = coverTurnShortage(state, shift.id, article, -hint.residualCups).uncovered;
                  const loss = servedCupLoss(
                    state,
                    employee,
                    article,
                    quantity,
                    shift.closedAt ?? employee.at,
                  );
                  return (
                    loss && (
                      <p className="notice info" key={hint.sizeId}>
                        Pérdida de {quantity} · {loss.size.name} servido con licor · venta{' '}
                        {money(loss.saleValue * quantity)} · costo {money(loss.unitCost * quantity)}.
                      </p>
                    )
                  );
                })}
          </FieldsForm>
        </Modal>
      )}
    </div>
  );
}
