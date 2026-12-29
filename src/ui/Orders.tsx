import { orderedFlavors } from '../domain/flavors.ts';
import { businessDay, periodStart } from '../domain/business-date.ts';
import { Fragment, useState, type ReactNode } from 'react';
import { Check, Search, FilePlus2, Plus, Trash2, ArrowRightLeft } from 'lucide-react';
import { useApp } from '../lib/store.tsx';
import type { CommandType, Order, Payment } from '../domain/types.ts';
import { canWork, hasPermission, isShiftCashier } from '../domain/access.ts';
import { currentPayments, paymentMethod } from '../domain/engine.ts';
import { orderPaymentLabels } from '../domain/payment-methods.ts';
import { VOID_REASONS } from '../domain/pending-void.ts';
import { operatingShift } from '../domain/employee-view.ts';
import { FlavorPortions, flavorName, portionLabel } from './FlavorDetails.tsx';
import { transferAccountName } from './payment-labels.ts';
import { TastingsEditor } from './TastingsEditor.tsx';
import { transferAccounts } from './Pos.tsx';
import {
  Badge,
  Empty,
  FieldsForm,
  Modal,
  Panel,
  date,
  localDateTime,
  money,
  orderLabel,
  stateNames,
  utc,
  type Field,
  MoneyInput,
} from './components.tsx';

export interface DraftLine {
  flavorId: string;
  flavorIds?: string[];
  sizeId: string;
  quantity: number;
  unitPrice?: number;
}
export function LinesEditor({
  value,
  onChange,
  prices = false,
}: {
  value: DraftLine[];
  onChange: (lines: DraftLine[]) => void;
  prices?: boolean;
}) {
  const { state } = useApp().data!;
  return (
    <div className="lines-editor">
      {value.map((line, i) => (
        <Fragment key={i}>
          <div className="edit-line">
            <label>
              Sabor
              <select
                required
                value={line.flavorIds ? '__mix__' : line.flavorId}
                onChange={(e) =>
                  onChange(
                    value.map((l, j) =>
                      j === i
                        ? e.target.value === '__mix__'
                          ? { ...l, flavorIds: l.flavorId ? [l.flavorId] : [] }
                          : { ...l, flavorId: e.target.value, flavorIds: undefined }
                        : l,
                    ),
                  )
                }
              >
                <option value="">Seleccionar…</option>
                <option value="__mix__">Combinado / bomba</option>
                {orderedFlavors(state.flavors)
                  .filter((x) => x.active)
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Tamaño
              <select
                required
                value={line.sizeId}
                onChange={(e) =>
                  onChange(value.map((l, j) => (j === i ? { ...l, sizeId: e.target.value } : l)))
                }
              >
                <option value="">Seleccionar…</option>
                {state.sizes
                  .filter((x) => x.active)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Unidades
              <input
                type="number"
                required
                min="1"
                max="500"
                value={line.quantity}
                onChange={(e) =>
                  onChange(value.map((l, j) => (j === i ? { ...l, quantity: Number(e.target.value) } : l)))
                }
              />
            </label>
            {prices && (
              <label>
                Precio unitario cobrado
                <MoneyInput
                  required
                  preview={false}
                  amount={line.unitPrice ?? null}
                  onChange={(_, amount) =>
                    onChange(value.map((l, j) => (j === i ? { ...l, unitPrice: amount ?? 0 } : l)))
                  }
                />
              </label>
            )}
            <button
              className="icon-button"
              type="button"
              aria-label="Eliminar línea"
              disabled={value.length === 1}
              onClick={() => onChange(value.filter((_, j) => j !== i))}
            >
              <Trash2 size={16} />
            </button>
          </div>
          {line.flavorIds && (
            <fieldset className="mix-editor">
              <legend>Sabores del vaso {i + 1} · partes iguales</legend>
              {orderedFlavors(state.flavors)
                .filter((flavor) => flavor.active)
                .map((flavor) => (
                  <label className="check-inline" key={flavor.id}>
                    <input
                      type="checkbox"
                      checked={line.flavorIds!.includes(flavor.id)}
                      onChange={(event) => {
                        const flavorIds = event.target.checked
                          ? [...line.flavorIds!, flavor.id]
                          : line.flavorIds!.filter((id) => id !== flavor.id);
                        onChange(
                          value.map((l, j) =>
                            j === i ? { ...l, flavorId: flavorIds[0] ?? '', flavorIds } : l,
                          ),
                        );
                      }}
                    />
                    {flavor.name}
                    {line.flavorIds!.includes(flavor.id) && (
                      <small>
                        {portionLabel(
                          (state.sizes.find((size) => size.id === line.sizeId)?.ounces ?? 0) /
                            line.flavorIds!.length,
                          line.flavorIds!.length,
                        )}
                      </small>
                    )}
                  </label>
                ))}
            </fieldset>
          )}
        </Fragment>
      ))}
      <button
        type="button"
        className="text-button"
        onClick={() =>
          onChange([
            ...value,
            { flavorId: '', sizeId: state.sizes.find((x) => x.active)?.id ?? '', quantity: 1 },
          ])
        }
      >
        <Plus size={15} />
        Agregar producto
      </button>
    </div>
  );
}
export function Orders() {
  const app = useApp(),
    { state, actor, profiles } = app.data!,
    [filter, setFilter] = useState('pending'),
    [promotion, setPromotion] = useState('all'),
    [period, setPeriod] = useState('all'),
    [day, setDay] = useState(businessDay()),
    [method, setMethod] = useState('all'),
    [shiftId, setShiftId] = useState(''),
    [query, setQuery] = useState(''),
    [detailsId, setDetailsId] = useState<string | null>(null),
    [replace, setReplace] = useState<Order | null>(null),
    [paper, setPaper] = useState(false),
    [error, setError] = useState(''),
    [form, setForm] = useState<{
      title: string;
      intro?: ReactNode;
      type: CommandType;
      fields: Field[];
      extra: Record<string, unknown>;
    } | null>(null);
  const details = state.orders.find((order) => order.id === detailsId);
  const active = operatingShift(state);
  const payments = currentPayments(state.payments);
  const promotionOptions = new Map(state.promotions.map((item) => [item.id, item.name]));
  for (const order of state.orders)
    for (const line of order.lines)
      for (const rule of line.appliedRules ?? [])
        promotionOptions.set(rule.promotion.id, rule.promotion.name);
  const hasPromotion = (order: Order) =>
    order.lines.some((line) =>
      promotion === 'any'
        ? line.discount > 0 && (line.promotionId || line.appliedRules?.length)
        : line.promotionId === promotion ||
          line.appliedRules?.some((rule) => rule.promotion.id === promotion),
    );
  const showPaymentMethod = filter !== 'pending';
  const paymentMethods = orderPaymentLabels(state);
  const paymentLabel = (x: Payment) =>
    paymentMethod(x) === 'cash'
      ? 'Efectivo'
      : [
          'Transferencia',
          transferAccountName(state.locations.find((l) => l.id === x.accountId)),
          x.reference && `ref ${x.reference}`,
        ]
          .filter(Boolean)
          .join(' · ');
  /** Selector de cómo se devuelve el dinero; propone el medio de la venta original. */
  const refundField = (o: Order): Field[] => {
    const accounts = transferAccounts(state, true);
    if (!accounts.length) return [];
    const paid = payments.find((x) => x.orderId === o.id && x.amount > 0);
    const value =
      paid && paymentMethod(paid) === 'transfer' && accounts.some((a) => a.id === paid.accountId)
        ? `transfer:${paid.accountId}`
        : 'cash';
    return [
      {
        name: 'refundTo',
        label: 'Cómo se devuelve el dinero',
        type: 'select',
        required: true,
        value,
        options: [
          { value: 'cash', label: 'Efectivo de la caja' },
          ...accounts.map((a) => ({
            value: `transfer:${a.id}`,
            label: `Transferencia desde ${transferAccountName(a)}`,
          })),
        ],
      },
    ];
  };
  const canCash =
    hasPermission(actor, 'payments') && isShiftCashier({ ...actor, online: app.online }, active);
  const rows = [...state.orders]
    .reverse()
    .filter(
      (o) =>
        o.status !== 'cancelled' &&
        (actor.role === 'admin' || o.shiftId === active?.id) &&
        (!shiftId || o.shiftId === shiftId) &&
        (promotion === 'all' || hasPromotion(o)) &&
        (period === 'all' ||
          periodStart(businessDay(o.originalAt ?? o.createdAt), period) === periodStart(day, period)) &&
        (method === 'all' ||
          (paymentMethods[o.id] ?? []).some((key) =>
            method === 'cash' ? key === 'Efectivo' : key.startsWith('Transferencia'),
          )) &&
        (filter === 'all' ||
          (filter === 'pending' &&
            (['open', 'void_requested', 'unpaid_incident'].includes(o.status) ||
              (o.status !== 'tasting_only' && o.lines.some((x) => x.delivered < x.quantity)))) ||
          (filter === 'paid' && o.status === 'paid')) &&
        `${orderLabel(o)} ${profiles.find((x) => x.id === o.sellerId)?.name}`
          .toLowerCase()
          .includes(query.toLowerCase()),
    );
  return (
    <div className="page-stack">
      <div className="page-toolbar">
        <div>
          <h2>Pedidos y entregas</h2>
          <p>Lo solicitado, lo entregado y lo cobrado, por separado.</p>
        </div>
        {actor.role === 'admin' && (
          <button className="button secondary" onClick={() => setPaper(true)}>
            <FilePlus2 size={17} />
            Ingresar desde papel
          </button>
        )}
      </div>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <Panel>
        <div className="table-toolbar">
          <div className="segmented">
            <button className={filter === 'pending' ? 'active' : ''} onClick={() => setFilter('pending')}>
              Pendientes
            </button>
            <button className={filter === 'paid' ? 'active' : ''} onClick={() => setFilter('paid')}>
              Cobrados
            </button>
            <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
              {actor.role === 'admin' ? 'Historial' : 'Todos del turno'}
            </button>
          </div>
          <select
            aria-label="Filtrar por promoción"
            value={promotion}
            onChange={(event) => {
              setPromotion(event.target.value);
              if (event.target.value !== 'all') setFilter('all');
            }}
          >
            <option value="all">Todas las promociones</option>
            <option value="any">Con promoción</option>
            {[...promotionOptions].map(([key, name]) => (
              <option value={key} key={key}>
                {name}
              </option>
            ))}
          </select>
          <label>
            Período{' '}
            <select value={period} onChange={(e) => setPeriod(e.target.value)}>
              <option value="all">Todo</option>
              <option value="day">Día</option>
              <option value="week">Semana</option>
            </select>
          </label>
          {period !== 'all' && (
            <input
              aria-label="Fecha de pedidos"
              type="date"
              value={day}
              onChange={(e) => e.target.value && setDay(e.target.value)}
            />
          )}
          <label>
            Medio de pago{' '}
            <select value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="all">Todos</option>
              <option value="cash">Efectivo</option>
              <option value="transfer">Transferencia</option>
            </select>
          </label>
          {actor.role === 'admin' && (
            <label>
              Turno{' '}
              <select value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
                <option value="">Todos</option>
                {[...state.shifts].reverse().map((shift) => (
                  <option key={shift.id} value={shift.id}>
                    {date(shift.openedAt ?? shift.requestedAt)} ·{' '}
                    {profiles.find((item) => item.id === shift.cashierId)?.name ?? 'Usuario archivado'}
                  </option>
                ))}
              </select>
            </label>
          )}
          <input
            className="search"
            placeholder="Buscar por número, nombre o responsable…"
            aria-label="Buscar pedido"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {rows.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pedido</th>
                  <th>Productos</th>
                  <th>Total</th>
                  {showPaymentMethod && <th>Medio de pago</th>}
                  <th>Estado</th>
                  <th>Acciones</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <button className="text-button strong" onClick={() => setDetailsId(o.id)}>
                        {orderLabel(o)}
                      </button>
                      <small>{date(o.originalAt ?? o.createdAt)}</small>
                      {o.addedAtClosing && <small>Agregada en el cierre</small>}
                      <small>
                        {profiles.find((x) => x.id === o.sellerId)?.name}
                        {o.origin === 'paper' ? ' · Desde papel' : ''}
                      </small>
                    </td>
                    <td>
                      {o.lines.map((l) => (
                        <div key={l.id}>
                          {l.quantity} × {flavorName(l, state.flavors)} ·{' '}
                          {state.sizes.find((x) => x.id === l.sizeId)?.name}
                          <FlavorPortions line={l} state={state} />
                          {l.appliedRules?.some((rule) => rule.promotion.courtesyOnly) && (
                            <small>Cortesía aplicada al vaso completo</small>
                          )}
                          <small>
                            {l.delivered}/{l.quantity} entregados
                          </small>
                        </div>
                      ))}
                      {o.tastings.length > 0 && <small>{o.tastings.length} degustaciones</small>}
                      {o.additions?.map((item) => (
                        <small key={item.id}>
                          {item.quantity} × {item.name}
                        </small>
                      ))}
                    </td>
                    <td>
                      {money(o.total)}
                      {o.lines.some((line) => line.discount > 0) && (
                        <small>
                          Descuento {money(o.lines.reduce((sum, line) => sum + line.discount, 0))}
                        </small>
                      )}
                    </td>
                    {showPaymentMethod && <td>{paymentMethods?.[o.id]?.join(' / ') ?? '—'}</td>}
                    <td>
                      <Badge
                        tone={
                          o.status === 'paid'
                            ? 'green'
                            : ['void_requested', 'unpaid_incident'].includes(o.status)
                              ? 'orange'
                              : 'neutral'
                        }
                      >
                        {stateNames[o.status]}
                      </Badge>
                    </td>
                    <td>
                      <div className="table-actions">
                        {o.cashHandoff !== 'draft' &&
                          ['open', 'paid'].includes(o.status) &&
                          o.lines.some((x) => x.delivered < x.quantity) && (
                            <button
                              className="button small primary"
                              disabled={!canWork(actor, state, 'deliveries', o.shiftId)}
                              onClick={async () => {
                                try {
                                  await app.run('deliver', { orderId: o.id, expectedVersion: o.version });
                                  app.toast('Entrega registrada.');
                                } catch (e) {
                                  setError((e as Error).message);
                                }
                              }}
                            >
                              <Check size={15} />
                              Entregar pendientes
                            </button>
                          )}
                        {o.status === 'paid' && canWork(actor, state, 'payments', o.shiftId) && (
                          <button
                            className="button small secondary"
                            onClick={() =>
                              setForm({
                                title: 'Solicitar anulación completa',
                                intro: (
                                  <>
                                    <p>
                                      Anula una venta cuando se registró mal (dos veces, otro sabor u otro
                                      tamaño) o el cliente no la quiso y se le devolvió la plata. Todo vuelve
                                      al inventario y, si hay que cobrarla de nuevo, regístrala otra vez.
                                    </p>
                                    <p>
                                      Si se botó algo (líquido, dulces o vaso), eso es un daño: repórtalo en
                                      Daños.
                                    </p>
                                  </>
                                ),
                                type: 'request_void',
                                extra: { orderId: o.id },
                                fields: [
                                  {
                                    name: 'voidReason',
                                    label: 'Motivo',
                                    type: 'select',
                                    required: true,
                                    options: VOID_REASONS.map((value) => ({ value, label: value })),
                                  },
                                  {
                                    name: 'notes',
                                    label: 'Nota (obligatoria si el motivo es «Otro»)',
                                    type: 'textarea',
                                  },
                                  {
                                    name: 'evidenceId',
                                    label: 'Foto de soporte',
                                    type: 'photo',
                                    required: true,
                                  },
                                ],
                              })
                            }
                          >
                            Solicitar anulación
                          </button>
                        )}
                        {actor.role !== 'admin' &&
                          o.status === 'paid' &&
                          canWork(actor, state, 'orders', o.shiftId) &&
                          (state.paymentChangeOrderIds?.includes(o.id) ? (
                            <small>Cambio de medio solicitado</small>
                          ) : (
                            <button
                              className="button small secondary"
                              disabled={!app.online}
                              onClick={() =>
                                setForm({
                                  title: 'Pedir cambio de medio de pago',
                                  type: 'request_payment_change',
                                  extra: { orderId: o.id },
                                  fields: [
                                    { name: 'notes', label: 'Nota', type: 'textarea', required: true },
                                  ],
                                })
                              }
                            >
                              Pedir cambio de medio de pago
                            </button>
                          ))}
                        {actor.role === 'admin' && o.status === 'voided' && !o.resolvedAt && canCash && (
                          <>
                            <button className="button small secondary" onClick={() => setReplace(o)}>
                              <ArrowRightLeft size={15} />
                              Corregir ticket
                            </button>
                            <button
                              className="button small secondary"
                              onClick={() =>
                                setForm({
                                  title: 'Registrar reembolso completo',
                                  type: 'refund_order',
                                  extra: { orderId: o.id },
                                  fields: [
                                    ...refundField(o),
                                    {
                                      name: 'evidenceId',
                                      label: 'Comprobante del reembolso',
                                      type: 'photo',
                                      required: true,
                                    },
                                  ],
                                })
                              }
                            >
                              Reembolsar
                            </button>
                          </>
                        )}
                        {o.status === 'open' && o.lines.some((x) => x.delivered) && canCash && (
                          <button
                            className="button small secondary"
                            onClick={() =>
                              setForm({
                                title: 'Registrar pedido sin pagar',
                                type: 'unpaid',
                                extra: { orderId: o.id },
                                fields: [
                                  { name: 'notes', label: 'Qué ocurrió', type: 'textarea', required: true },
                                ],
                              })
                            }
                          >
                            No se pagó
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title="Todo en su lugar"
            description="Los pedidos aparecerán aquí al comenzar la operación."
          />
        )}
      </Panel>
      {details && (
        <Modal title={`Pedido ${orderLabel(details)}`} onClose={() => setDetailsId(null)}>
          <div className="detail-content">
            <p>
              {stateNames[details.status]} · {date(details.createdAt)}
            </p>
            {details.replacesId && (
              <div className="notice info">
                Este ticket sustituye una venta anulada y conserva su relación con pagos y consumos.
              </div>
            )}
            <dl>
              {details.lines.some((line) => line.discount > 0) && (
                <>
                  <dt>Precio normal</dt>
                  <dd>
                    {money(details.total + details.lines.reduce((sum, line) => sum + line.discount, 0))}
                  </dd>
                  <dt>Descuento</dt>
                  <dd>{money(details.lines.reduce((sum, line) => sum + line.discount, 0))}</dd>
                </>
              )}
              <dt>Total del pedido</dt>
              <dd>{money(details.total)}</dd>
              <dt>Origen</dt>
              <dd>{details.origin === 'paper' ? `Planilla · ${details.paperFolio}` : 'App'}</dd>
              <dt>Cobrado</dt>
              <dd>{date(details.paidAt)}</dd>
              {payments
                .filter((x) => x.orderId === details.id)
                .map((x) => (
                  <Fragment key={x.id}>
                    <dt>{x.amount < 0 ? 'Devolución' : 'Medio de pago'}</dt>
                    <dd>
                      {money(Math.abs(x.amount))} · {paymentLabel(x)}
                    </dd>
                  </Fragment>
                ))}
            </dl>
            {details.lines.map((l) => (
              <div className="list-row" key={l.id}>
                <div>
                  <strong>
                    {flavorName(l, state.flavors)} · {state.sizes.find((x) => x.id === l.sizeId)?.name}
                  </strong>
                  <FlavorPortions line={l} state={state} />
                  {l.appliedRules?.some((rule) => rule.promotion.courtesyOnly) && (
                    <small>Cortesía aplicada al vaso completo</small>
                  )}
                  <small>
                    {l.quantity} solicitados · {l.delivered} entregados
                  </small>
                  {l.discount > 0 && <small>Descuento: {money(l.discount)}</small>}
                  {l.appliedRules?.map((rule) => (
                    <small key={`${rule.promotion.id}:${rule.couponId ?? ''}:${rule.unitAmount}`}>
                      {rule.promotion.name} · {rule.quantity} producto(s) · Por producto{' '}
                      {money(rule.unitAmount)}
                      {rule.couponId &&
                        ` · ${rule.couponCode ?? state.coupons.find((item) => item.id === rule.couponId)?.code ?? 'Cupón'}`}
                    </small>
                  ))}
                </div>
                <strong>{money(l.listPrice * l.quantity - l.discount)}</strong>
              </div>
            ))}
            {details.additions?.map((item) => (
              <div className="list-row" key={item.id}>
                <span>
                  {item.quantity} × {item.name}
                </span>
                <strong>{money(item.quantity * item.unitPrice)}</strong>
              </div>
            ))}
            <TastingsEditor order={details} showDates />
          </div>
        </Modal>
      )}
      {form && (
        <Modal title={form.title} onClose={() => setForm(null)}>
          {form.intro && <div className="notice info">{form.intro}</div>}
          <FieldsForm
            fields={form.fields}
            onCancel={() => setForm(null)}
            onSubmit={async (v) => {
              const { refundTo, ...values } = v;
              // «cash» o «transfer:<cuenta>»: cómo sale el dinero del reembolso.
              const [method, accountId] = String(refundTo ?? '').split(':');
              const result = await app.run(form.type, {
                ...form.extra,
                ...values,
                ...(refundTo ? { method, accountId } : {}),
              });
              setForm(null);
              app.toast(form.type === 'request_payment_change' ? result.message : 'Registro guardado.');
            }}
          />
        </Modal>
      )}
      {replace && <ReplaceDialog order={replace} onClose={() => setReplace(null)} />}
      {paper && <PaperDialog onClose={() => setPaper(false)} />}
    </div>
  );
}
function ReplaceDialog({ order, onClose }: { order: Order; onClose: () => void }) {
  const app = useApp(),
    [lines, setLines] = useState<DraftLine[]>(
      order.lines.map((l) => ({
        flavorId: l.flavorId,
        flavorIds: l.flavorIds,
        sizeId: l.sizeId,
        quantity: l.quantity,
      })),
    ),
    [same, setSame] = useState(true),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <Modal title="Crear ticket correcto" onClose={onClose}>
      <form
        className="fields-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await app.run('replace_order', { orderId: order.id, lines, sameDelivery: same });
            app.toast(
              'Ticket sustituto creado. Ábrelo en Mostrador para cobrar la diferencia o registrar el vuelto.',
            );
            onClose();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="notice info">
          Se aplicará el pago anterior de {money(order.total)}. El nuevo ticket conserva la relación con esta
          anulación.
        </div>
        <LinesEditor value={lines} onChange={setLines} />
        <label className="check-inline">
          <input type="checkbox" checked={same} onChange={(e) => setSame(e.target.checked)} />
          Es el mismo producto físico ya entregado; corregir el registro sin duplicar el consumo.
        </label>
        {!same && (
          <p>Los productos nuevos descontarán inventario al entregarse. El consumo anterior se conserva.</p>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <button className="button primary" disabled={busy}>
          Crear ticket sustituto
        </button>
      </form>
    </Modal>
  );
}
function PaperDialog({ onClose }: { onClose: () => void }) {
  const app = useApp(),
    { state } = app.data!,
    accounts = transferAccounts(state),
    [lines, setLines] = useState<DraftLine[]>([
      {
        flavorId: '',
        sizeId: state.sizes.find((x) => x.active)?.id ?? '',
        quantity: 1,
        unitPrice: undefined,
      },
    ]);
  return (
    <Modal title="Ingresar pedido desde planilla" onClose={onClose}>
      <p className="modal-intro">
        Una fila por pedido. Conserva el folio y la hora original; adjunta la hoja. Este registro no debe
        repetirse en otro dispositivo.
      </p>
      <FieldsForm
        fields={[
          {
            name: 'shiftId',
            label: 'Turno al que pertenece',
            type: 'select',
            required: true,
            options: state.shifts.map((s) => ({
              value: s.id,
              label: `${date(s.openedAt ?? s.requestedAt)} · ${s.status}`,
            })),
          },
          { name: 'paperFolio', label: 'Folio único del pedido', required: true },
          {
            name: 'originalAt',
            label: 'Hora original (Colombia)',
            type: 'datetime-local',
            required: true,
            value: localDateTime(),
          },
          { name: 'evidenceId', label: 'Foto de la planilla', type: 'photo', required: true },
          ...(accounts.length
            ? [
                {
                  name: 'paidWith',
                  label: 'Cómo pagó el cliente',
                  type: 'select',
                  required: true,
                  value: 'cash',
                  options: [
                    { value: 'cash', label: 'Efectivo' },
                    ...accounts.map((a) => ({
                      value: `transfer:${a.id}`,
                      label: `Transferencia a ${transferAccountName(a)}`,
                    })),
                  ],
                } satisfies Field,
              ]
            : []),
          { name: 'delivered', label: 'Productos entregados', type: 'checkbox', value: true },
          { name: 'notes', label: 'Novedades', type: 'textarea' },
        ]}
        onCancel={onClose}
        submit="Registrar pedido desde papel"
        onSubmit={async (v) => {
          const { paidWith, ...values } = v;
          const [method, accountId] = String(paidWith ?? 'cash').split(':');
          await app.run('record_paper' as CommandType, {
            ...values,
            method,
            accountId,
            lines,
            originalAt: utc(v.originalAt),
          });
          app.toast('Pedido de planilla registrado.');
          onClose();
        }}
      >
        <LinesEditor value={lines} onChange={setLines} prices />
      </FieldsForm>
    </Modal>
  );
}
