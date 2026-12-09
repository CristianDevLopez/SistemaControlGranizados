import { useState } from 'react';
import { articles } from '../domain/engine.ts';
import { closingCupPackageHints, closingHints } from '../domain/closing-hints.ts';
import { canCorrectTurn, nextOpeningReview, previewTurnCorrection } from '../domain/turn-correction.ts';
import { DomainError, type Command, type Shift } from '../domain/types.ts';
import { mermaDate } from '../domain/mermas.ts';
import type { ClosingProposal } from '../domain/v4-types.ts';
import { parseMoney } from '../lib/money.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, date, localDateTime, money, utc, type Field } from './components.tsx';

const kinds = [
  { value: 'opening_add', label: 'Se abrió algo sin registrar' },
  { value: 'sale_add', label: 'Se vendió algo sin registrar' },
  { value: 'sale_void', label: 'Se registró una venta de más' },
  { value: 'sale_change', label: 'Se digitó mal el tamaño o el sabor' },
  { value: 'payment', label: 'Se cobró por otro medio de pago' },
  { value: 'shortage', label: 'Faltó algo' },
  { value: 'surplus', label: 'Sobró algo' },
];
type Row = { id: string; preset?: Record<string, unknown> };
const numbers = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });
const newRow = (preset?: Row['preset']): Row => ({ id: crypto.randomUUID(), preset });

export function TurnCorrectionButton({ shift, hintSizeId }: { shift: Shift; hintSizeId?: string }) {
  const app = useApp();
  const { state, actor } = app.data!;
  const [open, setOpen] = useState(false);
  if (actor.role !== 'admin' || !canCorrectTurn(state, shift, actor.id)) return null;
  return (
    <>
      <button className="button primary" onClick={() => setOpen(true)}>
        {hintSizeId ? 'Usar esta' : 'Corregir este turno'}
      </button>
      {open && <TurnCorrection shift={shift} hintSizeId={hintSizeId} onClose={() => setOpen(false)} />}
    </>
  );
}

export function TurnCorrectionSummary({ proposal }: { proposal: ClosingProposal }) {
  const { state } = useApp().data!;
  const summary = proposal.turnCorrection;
  if (!summary) return null;
  const names = new Map(articles(state).map((item) => [item.id, item.name]));
  names.set('cash', 'Efectivo');
  return (
    <div>
      <strong>Qué pasa al aprobar</strong>
      {summary.matchedOpenings?.map((item) => (
        <p key={item.lossId}>
          Se cruza con la pérdida del turno · {names.get(item.article) ?? item.article} · {item.quantity}
        </p>
      ))}
      {summary.inventory.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Artículo</th>
                <th>Antes</th>
                <th>Después</th>
                <th>Inventario de hoy</th>
              </tr>
            </thead>
            <tbody>
              {summary.inventory.map((row) => (
                <tr key={row.article}>
                  <th>{names.get(row.article) ?? 'Artículo archivado'}</th>
                  <td>{numbers.format(row.before)}</td>
                  <td>{numbers.format(row.after)}</td>
                  <td>
                    {row.covered
                      ? 'Ya se contó después del turno'
                      : row.todayBefore === row.todayAfter
                        ? 'Sin ajuste'
                        : `${numbers.format(row.todayBefore)} → ${numbers.format(row.todayAfter)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {summary.money.length ? (
        summary.money.map((row) => (
          <p key={row.account}>
            {row.account === 'cash'
              ? 'Efectivo esperado'
              : (state.locations.find((item) => item.id === row.account)?.name ?? 'Transferencia')}
            {' · '}
            {money(row.before)} → {money(row.after)}
          </p>
        ))
      ) : (
        <p>La plata esperada del turno queda igual.</p>
      )}
      {summary.losses.map((loss) => (
        <p key={loss.article}>
          {names.get(loss.article) ?? 'Artículo archivado'} · {numbers.format(loss.quantity)}{' '}
          {loss.article.startsWith('cup:') &&
            (loss.quantity === 1 ? 'vaso servido con licor · ' : 'vasos servidos con licor · ')}
          costo {money(loss.cost)} · venta {money(loss.saleValue)} ·{' '}
          {loss.closed ? 'Pérdida cerrada' : 'Pérdida abierta'}
        </p>
      ))}
    </div>
  );
}

function TurnCorrection({
  shift,
  hintSizeId,
  onClose,
}: {
  shift: Shift;
  hintSizeId?: string;
  onClose: () => void;
}) {
  const app = useApp();
  const { state, actor } = app.data!;
  const count = state.counts.find((item) => item.id === shift.closingCountId)!;
  const closingAt = localDateTime(new Date(shift.closedAt ?? count.at));
  const cupHints = closingCupPackageHints(state, shift, count);
  const openingPreset = (hint: (typeof cupHints)[number]) => ({
    kind: 'opening_add',
    article: 'package:' + hint.sizeId,
    quantity: hint.packages,
    at: closingAt,
    packageHint: true,
  });
  const hintRows = (hint: (typeof cupHints)[number]) => [
    newRow(openingPreset(hint)),
    ...(hint.residualCups < 0
      ? [
          newRow({
            kind: 'shortage',
            article: 'cup:' + hint.sizeId,
            quantity: -hint.residualCups,
            recoverable: 'yes',
          }),
        ]
      : []),
  ];
  const [rows, setRows] = useState<Row[]>(() => {
    const hint = cupHints.find((item) => item.sizeId === hintSizeId);
    return hint ? hintRows(hint) : [newRow()];
  });
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [id] = useState(() => crypto.randomUUID());
  const originalSales = state.orders.filter((item) => item.shiftId === shift.id && item.status === 'paid');
  const inventory = articles(state).map((item) => ({ value: item.id, label: item.name }));
  const paymentOptions = [
    { value: 'cash', label: 'Efectivo' },
    ...state.locations
      .filter((item) => item.active && item.type === 'bank')
      .map((item) => ({
        value: 'transfer:' + item.id,
        label: item.name,
      })),
  ];
  const sizeOptions = state.sizes
    .filter((item) => item.active)
    .map((item) => ({ value: item.id, label: item.name }));
  const read = (row: Row, name: string, current = values) =>
    current[row.id + ':' + name] ?? row.preset?.[name];
  const entry = (row: Row, current = values) => {
    const payment = String(read(row, 'payment', current) ?? '');
    const date = read(row, 'at', current);
    const article = read(row, 'article', current);
    const enteredQuantity = read(row, 'quantity', current);
    const amount = article === 'cash' ? parseMoney(enteredQuantity) : Number(enteredQuantity);
    return {
      kind: read(row, 'kind', current),
      article,
      quantity: amount,
      at: date ? utc(String(date)) : undefined,
      orderId: read(row, 'orderId', current),
      lineId: read(row, 'lineId', current),
      sizeId: read(row, 'sizeId', current),
      flavorIds: read(row, 'flavorIds', current),
      unitPrice: parseMoney(read(row, 'unitPrice', current)) ?? undefined,
      alcohol: read(row, 'alcohol', current) === 'alcohol',
      method: payment ? (payment === 'cash' ? 'cash' : 'transfer') : undefined,
      accountId: payment.startsWith('transfer:') ? payment.slice(9) : undefined,
      verified: read(row, 'verified', current),
      recoverable: read(row, 'recoverable', current),
      mermaId: read(row, 'mermaId', current),
      packageHint: row.preset?.packageHint === true,
    };
  };
  const payload = (current: Record<string, unknown>, preview = false) => ({
    action: shift.closingReview?.status === 'approved' ? 'closing_postreview' : 'closing_proposal',
    shiftId: shift.id,
    turnCorrection: true,
    entries: rows.map((row) => entry(row, current)),
    notes: current.notes || (preview ? 'Vista previa' : ''),
    ...(preview ? {} : { evidenceId: current.evidenceId }),
  });
  let proposal: ClosingProposal | undefined;
  let previewError = '';
  let pendingOpening: Shift | undefined;
  if (rows.every((row) => read(row, 'kind'))) {
    try {
      const at = new Date().toISOString();
      const command: Command = {
        id,
        type: 'v4',
        actorId: actor.id,
        deviceId: actor.deviceId,
        shiftId: shift.id,
        configVersion: state.settings[0].version,
        sequence: 1,
        at,
        payload: payload(values, true),
      };
      proposal = previewTurnCorrection({ state, command, actor, at });
    } catch (error) {
      previewError = (error as Error).message;
      if (error instanceof DomainError && error.code === 'OPENING_REVIEW_REQUIRED')
        pendingOpening = nextOpeningReview(state, shift);
    }
  }
  const fields: Field[] = rows.flatMap((row) => {
    const field = (definition: Field): Field => ({
      ...definition,
      name: row.id + ':' + definition.name,
      value: (row.preset?.[definition.name] as Field['value']) ?? definition.value,
    });
    const kind = read(row, 'kind');
    const result: Field[] = [
      { name: 'kind', label: '¿Qué pasó?', type: 'select', options: kinds, required: true },
    ];
    if (kind === 'opening_add') {
      result.push(
        {
          name: 'article',
          label: 'Paquete o bolsa',
          type: 'select',
          required: true,
          options: inventory.filter((item) => /^(package|sealed_bag|candy_pack):/.test(item.value)),
        },
        { name: 'quantity', label: 'Cuántos', type: 'number', min: 1, max: 100, step: '1', required: true },
        { name: 'at', label: 'Hora aproximada', type: 'datetime-local', value: closingAt, required: true },
      );
    }
    if (kind === 'sale_void' || kind === 'payment')
      result.push({
        name: 'orderId',
        label: 'Venta',
        type: 'select',
        required: true,
        options: originalSales.map((item) => ({
          value: item.id,
          label: `#${item.number} · ${money(item.total)}`,
        })),
      });
    if (kind === 'sale_change')
      result.push(
        {
          name: 'lineId',
          label: 'Producto en la venta',
          type: 'select',
          required: true,
          options: originalSales.flatMap((item) =>
            item.lines.map((line) => ({
              value: line.id,
              label: `#${item.number} · ${state.sizes.find((size) => size.id === line.sizeId)?.name ?? 'Producto'} · ${money(line.unitPrice)}`,
            })),
          ),
        },
        { name: 'sizeId', label: 'Tamaño correcto', type: 'select', options: sizeOptions },
        {
          name: 'flavorIds',
          label: 'Sabores correctos',
          type: 'multiselect',
          options: state.flavors
            .filter((item) => item.active)
            .map((item) => ({ value: item.id, label: item.name })),
        },
        { name: 'unitPrice', label: 'Precio unitario si hubo promoción', type: 'money' },
        {
          name: 'verified',
          label: 'Verifiqué cualquier diferencia cobrada por transferencia',
          type: 'checkbox',
        },
      );
    if (kind === 'sale_add')
      result.push(
        { name: 'sizeId', label: 'Tamaño', type: 'select', required: true, options: sizeOptions },
        {
          name: 'alcohol',
          label: 'Tipo de Bomba',
          type: 'select',
          required: true,
          options: [
            { value: 'alcohol', label: 'Con licor' },
            { value: 'plain', label: 'Sin licor' },
          ],
        },
      );
    if (kind === 'sale_add' || kind === 'payment') {
      result.push({
        name: 'payment',
        label: 'Medio de pago correcto',
        type: 'select',
        required: true,
        options: paymentOptions,
      });
      if (String(read(row, 'payment')).startsWith('transfer:'))
        result.push({ name: 'verified', label: 'Verifiqué el ingreso en la cuenta', type: 'checkbox' });
    }
    if (kind === 'shortage' || kind === 'surplus') {
      const article = read(row, 'article');
      result.push(
        {
          name: 'article',
          label: 'Artículo',
          type: 'select',
          required: true,
          options: [...inventory, { value: 'cash', label: 'Efectivo' }],
        },
        article === 'cash'
          ? { name: 'quantity', label: 'Valor', type: 'money', required: true }
          : { name: 'quantity', label: 'Cantidad', type: 'number', min: 0.01, step: '.01', required: true },
      );
      if (kind === 'shortage')
        result.push({
          name: 'recoverable',
          label: '¿Se puede recuperar?',
          type: 'select',
          required: true,
          options: [
            { value: 'yes', label: 'Sí' },
            { value: 'no', label: 'No' },
            { value: 'unknown', label: 'No se sabe' },
          ],
        });
      else {
        const openLosses = state.requests.filter(
          (item) =>
            item.merma?.article === article &&
            !item.merma?.superseded &&
            ['open', 'partial'].includes(item.merma?.state ?? ''),
        );
        if (openLosses.length)
          result.push({
            name: 'mermaId',
            label: 'Cruzar con una pérdida abierta (opcional)',
            type: 'select',
            options: openLosses.map((item) => ({
              value: item.id,
              label:
                date(mermaDate(state, item)) +
                ' · ' +
                (item.merma!.quantity -
                  item.merma!.recoveries.reduce((sum, item) => sum + item.quantity, 0)) +
                ' pendiente',
            })),
          });
      }
    }
    return result.map(field);
  });
  const seed = (preset: Row['preset']) =>
    setRows((list) => [...list.filter((row) => read(row, 'kind')), newRow(preset)]);
  return (
    <Modal title="Corregir este turno" onClose={onClose}>
      {cupHints.map((hint) => (
        <p className="notice info" key={hint.sizeId}>
          {hint.label}{' '}
          <button
            className="text-button"
            onClick={() =>
              setRows((current) => [...current.filter((row) => read(row, 'kind')), ...hintRows(hint)])
            }
          >
            Usar esta
          </button>
        </p>
      ))}
      {closingHints(state, shift.id, count).map((hint, index) => (
        <p className="notice info" key={index}>
          {hint.label}{' '}
          <button
            className="text-button"
            onClick={() =>
              seed({
                ...hint.correction,
                alcohol: hint.correction.alcohol ? 'alcohol' : 'plain',
                payment:
                  hint.correction.method === 'transfer' ? 'transfer:' + hint.correction.accountId : 'cash',
              })
            }
          >
            Usar esta
          </button>
        </p>
      ))}
      <FieldsForm
        fields={[
          ...fields,
          { name: 'notes', label: 'Nota de lo ocurrido', type: 'textarea', required: true },
          { name: 'evidenceId', label: 'Foto de prueba (opcional)', type: 'photo' },
        ]}
        onValuesChange={setValues}
        submit="Enviar para aprobación"
        submitDisabled={!!pendingOpening}
        onSubmit={async (current) => {
          const result = await app.run('v4', payload(current), { onlineOnly: true });
          app.toast(result.message);
          onClose();
        }}
      >
        <div className="button-row">
          <button
            type="button"
            className="button secondary"
            onClick={() => setRows((list) => [...list, newRow()])}
          >
            Agregar otra cosa
          </button>
          {rows.length > 1 && (
            <button
              type="button"
              className="text-button"
              onClick={() => setRows((list) => list.slice(0, -1))}
            >
              Quitar la última
            </button>
          )}
        </div>
        {proposal && <TurnCorrectionSummary proposal={proposal} />}
        {previewError && <p className="notice warning">{previewError}</p>}
        {pendingOpening && (
          <a href={'#review?registro=' + pendingOpening.id} onClick={onClose}>
            Ir al conteo
          </a>
        )}
      </FieldsForm>
    </Modal>
  );
}
