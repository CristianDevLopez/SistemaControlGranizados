import { useState } from 'react';
import { V4Reception } from './V4Reception.tsx';
import { expenseCategories } from '../domain/v4-catalog.ts';
import { Plus, Truck, ReceiptText, Check } from 'lucide-react';
import { useApp } from '../lib/store.tsx';
import { articles } from '../domain/engine.ts';
import { canWork, hasPermission, isShiftCashier } from '../domain/access.ts';
import type { Shipment } from '../domain/types.ts';
import { EvidenceButton } from './EvidenceButton.tsx';
import { ExpenseApproval } from './ExpenseApproval.tsx';
import { ExpenseCorrectionActions, ExpenseSplitDetails } from './ExpenseCorrections.tsx';
import { purchaseForExpense, purchaseLineAmount } from '../domain/expense-correction.ts';
import { recordBusinessDate } from '../domain/operating-day.ts';
import { isPayrollCategory, payrollAccruals } from '../domain/payroll.ts';
import { financialMonth, paymentOrigin } from '../domain/financial-month.ts';
import { canLinkLogistics, expenseParts } from '../domain/expense-parts.ts';
import { LogisticsPanel } from './LogisticsPanel.tsx';
import { PurchaseForm, purchaseCategoryField } from './PurchaseForm.tsx';
import { ReceiveMerchandise } from './Merchandise.tsx';
import {
  Badge,
  Empty,
  FieldsForm,
  Modal,
  Panel,
  date,
  money,
  stateNames,
  type Field,
} from './components.tsx';
export function Purchasing({ initial }: { initial?: { month: string; origin: string } } = {}) {
  const app = useApp(),
    { state, actor, profiles } = app.data!,
    admin = actor.role === 'admin';
  const active = state.shifts.find((shift) => shift.status === 'open');
  const canReceive = canWork(actor, state, 'inventory') && !state.settings[0].auditId;
  const [expense, setExpense] = useState(false),
    [expenseSource, setExpenseSource] = useState('cash'),
    [shipment, setShipment] = useState(false),
    [receive, setReceive] = useState<Shipment | null>(null),
    [error, setError] = useState('');
  const [category, setCategory] = useState('');
  const [tab, setTab] = useState<'expenses' | 'logistics'>('expenses');
  const [month, setMonth] = useState(() => initial?.month ?? financialMonth(state));
  const [categoryFilter, setCategoryFilter] = useState('');
  const [group, setGroup] = useState('');
  const [origin, setOrigin] = useState(initial?.origin ?? '');
  const [status, setStatus] = useState(initial ? 'approved' : '');
  const locationOptions = state.locations
    .filter((x) => x.active)
    .map((x) => ({ value: x.id, label: x.name }));
  const unpaidPurchases = state.shipments.filter(
    (shipment) =>
      !state.expenses.some(
        (expense) => shipment.expenseId === expense.id || shipment.id === expense.shipmentId,
      ),
  );
  const monthlyExpenses = state.expenses.flatMap((record) => {
    if (!admin) return [{ record, amount: record.amount }];
    const accruals = payrollAccruals(record, recordBusinessDate(state, record)).filter(({ date }) =>
      date.startsWith(month),
    );
    return accruals.length
      ? [{ record, amount: accruals.reduce((sum, day) => sum + day.expense.amount, 0) }]
      : [];
  });
  const origins = new Map(
    monthlyExpenses.map(({ record }) => {
      const payment = paymentOrigin(state, record);
      return [payment.id, payment.label];
    }),
  );
  const classes = monthlyExpenses.flatMap(({ record }) =>
    expenseParts(state, record).map((part) => part.classification),
  );
  const visibleExpenses = monthlyExpenses
    .flatMap(({ record, amount }) => {
      if ((origin && paymentOrigin(state, record).id !== origin) || (status && record.status !== status))
        return [];
      const matching = expenseParts(state, { ...record, amount }).filter(
        ({ classification }) =>
          (!categoryFilter || classification.name === categoryFilter) &&
          (!group || classification.group === group),
      );
      return matching.length
        ? [{ record, matching, amount: matching.reduce((sum, row) => sum + row.amount, 0) }]
        : [];
    })
    .toSorted((a, b) => b.record.at.localeCompare(a.record.at));
  const visibleUnpaid = unpaidPurchases.filter(
    (purchase) =>
      admin &&
      recordBusinessDate(state, purchase).startsWith(month) &&
      (!group || group === 'Mercancía e insumos') &&
      !categoryFilter &&
      (!status || status === 'unpaid') &&
      (!origin || origin === 'unpaid'),
  );
  const total = visibleExpenses
    .filter(({ record }) => status || ['approved', 'pending'].includes(record.status))
    .reduce((sum, { amount }) => sum + amount, 0);
  const purchasePhotos = new Map(state.expenses.map((item) => [item.id, item.evidenceId]));
  const expenseFields: Field[] = [
    {
      name: 'source',
      label: 'Pagado con',
      type: 'select',
      value: expenseSource,
      required: true,
      options: [
        ...(admin ? [{ value: 'treasury', label: 'Cuenta administrativa o caja principal' }] : []),
        { value: 'cash', label: 'Efectivo de la caja del turno' },
      ],
    },
    ...(admin && expenseSource === 'cash'
      ? [
          {
            name: 'shiftId',
            label: 'Turno a corregir',
            type: 'select' as const,
            required: !isShiftCashier({ ...actor, online: app.online }, active),
            hint: 'Déjalo vacío para registrar el gasto en tu turno abierto.',
            options: state.shifts
              .filter(
                (s) =>
                  (s.status === 'closed' || s.status === 'provisional') &&
                  Date.parse(s.openedAt ?? s.requestedAt) >= Date.now() - 45 * 86400000,
              )
              .sort((a, b) => (b.openedAt ?? b.requestedAt).localeCompare(a.openedAt ?? a.requestedAt))
              .map((s) => ({
                value: s.id,
                label: `${date(s.openedAt ?? s.requestedAt)} → ${s.closedAt ? date(s.closedAt) : 'Sin cierre'} · ${profiles.find((p) => p.id === s.cashierId)?.name ?? 'Responsable no disponible'}`,
              })),
          },
        ]
      : []),
    ...(expenseSource === 'treasury'
      ? [
          {
            name: 'locationId',
            label: 'Caja o cuenta que pagó',
            type: 'select' as const,
            required: true,
            options: locationOptions,
          },
        ]
      : []),
    {
      name: 'category',
      label: 'Categoría',
      type: 'select',
      required: true,
      options: [
        ...new Set([
          ...state.settings[0].expenseCategories,
          ...(expenseSource === 'treasury' ? ['Arriendo', 'Servicios', 'Seguridad', 'Publicidad'] : []),
        ]),
      ]
        .filter((name) => !isPayrollCategory(name))
        .map((x) => ({ value: x, label: x })),
    },
    { name: 'amount', label: 'Monto pagado', type: 'money', min: 1, required: true },
    { name: 'supplier', label: 'Proveedor', required: true },
    { name: 'evidenceId', label: 'Soporte fotográfico', type: 'photo' },
    { name: 'notes', label: 'Nota (obligatoria si no hay foto)', type: 'textarea' },
  ];
  const approve = async (expenseId: string, value: boolean) => {
    try {
      const result = await app.run('approve_expense', { expenseId, approve: value });
      app.toast(value ? 'Gasto aprobado.' : result.message);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (state.settings[0].v4Enabled) {
    const field = expenseFields.find((f) => f.name === 'category')!;
    const availableCategories = expenseCategories(state).filter(
      (c) =>
        c.active !== false &&
        c.group !== 'Mercancía e insumos' &&
        !isPayrollCategory(c.name) &&
        (admin || !c.adminOnly),
    );
    field.options = availableCategories.map((c) => ({ value: c.name, label: c.group + ' · ' + c.name }));
    if (
      admin &&
      availableCategories.some((c) => c.name === category && canLinkLogistics({ classification: c }))
    )
      expenseFields.push({
        name: 'shipmentIds',
        label: 'Ligar a compras o envíos (opcional)',
        type: 'multiselect',
        options: state.shipments
          .filter((s) => s.status !== 'voided')
          .map((s) => ({
            value: s.id,
            label: `Compra · ${s.supplier} · ${date(s.at)} · ${s.from}`,
          })),
      });
    if (availableCategories.find((c) => c.name === category)?.group === 'Otros')
      expenseFields.push(
        {
          name: 'nature',
          label: 'Costo o gasto',
          type: 'select',
          required: true,
          options: ['Costo', 'Gasto'].map((value) => ({ value, label: value })),
        },
        {
          name: 'behavior',
          label: 'Fijo o variable',
          type: 'select',
          required: true,
          options: ['Fijo', 'Variable'].map((value) => ({ value, label: value })),
        },
      );
  }
  if (state.settings[0].v4Enabled && !admin)
    return (
      <div className="page-stack">
        {isShiftCashier({ ...actor, online: app.online }, active) && canWork(actor, state, 'expenses') && (
          <button
            type="button"
            className="button primary"
            disabled={!app.online}
            onClick={() => setShipment(true)}
          >
            Compra en Tarazá
          </button>
        )}
        {hasPermission(actor, 'inventory') && <V4Reception />}
        {shipment && <ShipmentDialog cashierPurchase onClose={() => setShipment(false)} />}
      </div>
    );
  return (
    <div className="page-stack">
      <div className="page-toolbar">
        <div>
          <h2>Compras y gastos</h2>
          <p>
            {admin
              ? 'Registra compras, gastos del negocio y envíos de mercancía.'
              : 'Cuando llegue la mercancía, selecciona el envío y cuenta lo recibido.'}
          </p>
        </div>
        <div className="button-row">
          {(admin || canWork(actor, state, 'expenses')) && (
            <button
              className="button secondary"
              onClick={() => {
                setExpenseSource(admin ? 'treasury' : 'cash');
                setExpense(true);
              }}
            >
              <Plus size={17} />
              Registrar gasto
            </button>
          )}
          {admin && (
            <button className="button primary" onClick={() => setShipment(true)}>
              <Truck size={17} />
              Compra y envío
            </button>
          )}
        </div>
      </div>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {admin && (
        <>
          <div className="tabs" aria-label="Compras y gastos">
            <button
              className={tab === 'expenses' ? 'active' : ''}
              aria-pressed={tab === 'expenses'}
              onClick={() => setTab('expenses')}
            >
              Gastos
            </button>
            <button
              className={tab === 'logistics' ? 'active' : ''}
              aria-pressed={tab === 'logistics'}
              onClick={() => setTab('logistics')}
            >
              Logística
            </button>
          </div>
          <label className="field">
            Mes
            <input
              type="month"
              value={month}
              onChange={(event) => {
                if (!event.target.value) return;
                setMonth(event.target.value);
                setCategoryFilter('');
                setGroup('');
                setOrigin('');
              }}
            />
          </label>
          {tab === 'logistics' && (
            <>
              <LogisticsPanel month={month} />
              {state.settings[0].v4Enabled && <V4Reception />}
            </>
          )}
        </>
      )}
      {hasPermission(actor, 'inventory') &&
        !state.settings[0].v4Enabled &&
        (!admin || tab === 'logistics') && (
          <>
            <Panel title={admin ? 'Mercancía en camino y recibida' : 'Mercancía por recibir'}>
              {state.shipments.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Envío</th>
                        <th>Origen</th>
                        <th>Mercancía</th>
                        <th>Estado</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {[...state.shipments].reverse().map((s) => {
                        const photo = s.evidenceId ?? (s.expenseId && purchasePhotos.get(s.expenseId));
                        return (
                          <tr key={s.id}>
                            <td>
                              <strong>{s.supplier}</strong>
                              <small>{date(s.at)}</small>
                              <small>{s.notes}</small>
                            </td>
                            <td>{s.from}</td>
                            <td>
                              {admin
                                ? s.items.map((item, i) => (
                                    <small key={i}>
                                      {item.quantity} ×{' '}
                                      {articles(state).find((x) => x.id === item.article)?.name}
                                    </small>
                                  ))
                                : 'Se cuenta antes de ver lo enviado'}
                            </td>
                            <td>
                              <Badge tone={s.status === 'received' ? 'green' : 'orange'}>
                                {stateNames[s.status]}
                              </Badge>
                            </td>
                            <td>
                              {admin && photo && <EvidenceButton id={photo} />}
                              {(s.status === 'in_transit' || s.status === 'partial') && (
                                <button
                                  className="button small secondary"
                                  disabled={!canReceive || !app.online}
                                  onClick={() => setReceive(s)}
                                >
                                  Recibir a ciegas
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="Sin envíos registrados"
                  description="El admin declara la compra y el empleado registra lo que realmente llega."
                />
              )}
            </Panel>
            <Panel title="Recepciones y cruces">
              {state.receipts.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Recepción</th>
                        <th>Recibido y dañado</th>
                        {admin && <th>Diferencias contra envío</th>}
                        <th>Soporte</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...state.receipts].reverse().map((r) => (
                        <tr key={r.id}>
                          <td>
                            {date(r.at)}
                            <small>{profiles.find((x) => x.id === r.by)?.name}</small>
                            <small>{r.notes}</small>
                          </td>
                          <td>
                            {Object.entries(r.items).map(([k, v]) => (
                              <small key={k}>
                                {articles(state).find((x) => x.id === k)?.name}: {v} recibidos ·{' '}
                                {r.damaged[k] ?? 0} dañados
                              </small>
                            ))}
                          </td>
                          {admin && (
                            <td>
                              {Object.entries(r.differences ?? {})
                                .filter(([, v]) => v !== 0)
                                .map(([k, v]) => (
                                  <small className="negative" key={k}>
                                    {articles(state).find((x) => x.id === k)?.name}: {v > 0 ? '+' : ''}
                                    {v}
                                  </small>
                                ))}
                              {Object.values(r.differences ?? {}).every((v) => v === 0) && (
                                <Badge tone="green">Coincide</Badge>
                              )}
                            </td>
                          )}
                          <td>
                            <EvidenceButton id={r.evidenceId} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty title="Las recepciones aparecerán aquí" />
              )}
            </Panel>
          </>
        )}
      {tab === 'expenses' && hasPermission(actor, 'expenses') && (
        <Panel title="Compras y gastos registrados">
          {admin && (
            <>
              <div className="expense-filters">
                <ExpenseFilter
                  label="Categoría"
                  value={categoryFilter}
                  onChange={setCategoryFilter}
                  options={[...new Set(classes.map((item) => item.name))].sort().map((name) => [name, name])}
                />
                <ExpenseFilter
                  label="Grupo"
                  value={group}
                  onChange={setGroup}
                  options={[...new Set(classes.map((item) => item.group))].sort().map((name) => [name, name])}
                />
                <ExpenseFilter
                  label="Caja, cuenta o bolsillo"
                  value={origin}
                  onChange={setOrigin}
                  options={[...origins, ['unpaid', 'Pago sin registrar']]}
                />
                <ExpenseFilter
                  label="Estado"
                  value={status}
                  onChange={setStatus}
                  options={[
                    ...['approved', 'pending', 'rejected', 'voided'].map((key): [string, string] => [
                      key,
                      stateNames[key],
                    ]),
                    ['unpaid', 'Pago sin registrar'],
                  ]}
                />
              </div>
              <p>
                <strong>Total filtrado · {money(total)}</strong>
                <small>
                  {status ? 'Pagos del estado seleccionado' : 'Incluye gastos pendientes y aprobados'}
                </small>
              </p>
            </>
          )}
          {visibleExpenses.length || visibleUnpaid.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Registro</th>
                    <th>Monto</th>
                    <th>Pagado con</th>
                    <th>Estado</th>
                    <th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleExpenses.map(({ record: e, matching, amount }) => {
                    const purchase = purchaseForExpense(state, e);
                    return (
                      <tr key={e.id}>
                        <td>
                          <strong>
                            {e.splits?.length ? 'Gasto desglosado' : e.category} · {e.supplier}
                          </strong>
                          <small>{date(e.at)}</small>
                          {e.payroll && (
                            <small>
                              Pago original · {money(e.amount)} · total de los días del mes en la columna de
                              monto
                            </small>
                          )}
                          {purchase && (
                            <small>
                              {purchase.directPurchase
                                ? 'Convertido en compra'
                                : 'Compra · Mercancía e insumos'}
                            </small>
                          )}
                          {purchase && ['in_transit', 'partial'].includes(purchase.status) && (
                            <div>
                              <small>
                                La aprobación registra el pago. La mercancía entra cuando se registre la
                                recepción.
                              </small>
                              <ReceiveMerchandise shipment={purchase} label="Recibir ahora" />
                            </div>
                          )}
                          {e.splits?.length ? (
                            matching.map((part) => (
                              <small key={part.classification.name}>
                                {part.classification.name} · {money(part.amount)}
                                {part.notes && ' · ' + part.notes}
                              </small>
                            ))
                          ) : (
                            <small>{e.notes}</small>
                          )}
                          {admin && (
                            <details>
                              <summary>Detalle</summary>
                              <small>
                                Registró{' '}
                                {profiles.find((profile) => profile.id === e.by)?.name ??
                                  'Usuario registrado'}{' '}
                                · {date(e.at)}
                              </small>
                              {e.approvedBy && (
                                <small>
                                  {e.status === 'rejected' ? 'Rechazó' : 'Aprobó'}{' '}
                                  {profiles.find((profile) => profile.id === e.approvedBy)?.name ??
                                    'Administrador'}
                                  {e.decidedAt ? ' · ' + date(e.decidedAt) : ''}
                                </small>
                              )}
                              {e.splits?.length && (
                                <>
                                  <small>
                                    Pago original · {money(e.amount)} · {e.category}
                                  </small>
                                  <ExpenseSplitDetails expense={e} />
                                  <small>{e.notes}</small>
                                </>
                              )}
                              {!e.splits?.length && !!e.shipmentIds?.length && (
                                <small>{e.shipmentIds.length} envíos vinculados</small>
                              )}
                            </details>
                          )}
                        </td>
                        <td>{money(amount)}</td>
                        <td>{paymentOrigin(state, e).label}</td>
                        <td>
                          <Badge
                            tone={
                              e.status === 'approved' ? 'green' : e.status === 'rejected' ? 'red' : 'orange'
                            }
                          >
                            {stateNames[e.status]}
                          </Badge>
                        </td>
                        <td>
                          <div className="table-actions">
                            {e.evidenceId && <EvidenceButton id={e.evidenceId} />}
                            <ExpenseCorrectionActions expense={e} shipment={purchase} />
                            <ExpenseApproval expense={e} onDecision={(value) => void approve(e.id, value)} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {visibleUnpaid.toReversed().map((purchase) => (
                    <tr key={purchase.id}>
                      <td>
                        <strong>Compra · {purchase.supplier}</strong>
                        <small>{date(purchase.at)}</small>
                      </td>
                      <td>
                        {money(purchase.items.reduce((sum, line) => sum + purchaseLineAmount(line), 0))}
                      </td>
                      <td>Pago sin registrar</td>
                      <td>{stateNames[purchase.status]}</td>
                      <td>
                        <ExpenseCorrectionActions shipment={purchase} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="Sin compras ni gastos para estos filtros" />
          )}
        </Panel>
      )}
      {expense && (
        <Modal title="Registrar gasto pagado" onClose={() => setExpense(false)}>
          {expenseSource === 'treasury' && (
            <p className="modal-intro">
              Al aprobarse, el gasto se descuenta de la cuenta seleccionada y queda fuera del cuadre del
              turno.
            </p>
          )}
          <FieldsForm
            fields={expenseFields}
            onCancel={() => setExpense(false)}
            onValuesChange={(values) => {
              setExpenseSource(values.source);
              setCategory(values.category);
            }}
            onSubmit={async ({ source, shiftId, locationId, ...values }) => {
              await app.run('expense', {
                ...values,
                schemaVersion: 6,
                source,
                ...(source === 'cash' ? { shiftId } : { locationId }),
              });
              setExpense(false);
              app.toast('Gasto registrado, pendiente de aprobación.');
            }}
          />
        </Modal>
      )}
      {shipment && <ShipmentDialog onClose={() => setShipment(false)} />}
      {receive && <ReceiveDialog shipment={receive} onClose={() => setReceive(null)} />}
    </div>
  );
}

function ExpenseFilter({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: [string, string][];
}) {
  return (
    <label className="field">
      {label}
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Todos</option>
        {options.map(([key, name]) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

function ShipmentDialog({
  onClose,
  cashierPurchase = false,
}: {
  onClose: () => void;
  cashierPurchase?: boolean;
}) {
  const app = useApp();
  const [paidWith, setPaidWith] = useState('');
  const [from, setFrom] = useState('Medellín');
  const { actor, state } = app.data!;
  const cashAvailable =
    isShiftCashier(
      { ...actor, online: app.online },
      state.shifts.find((shift) => shift.status === 'open'),
    ) &&
    canWork(actor, state, 'expenses') &&
    !state.settings[0].auditId;
  return (
    <Modal title={cashierPurchase ? 'Compra en Tarazá' : 'Registrar compra y envío'} onClose={onClose}>
      <PurchaseForm
        fields={[
          { name: 'supplier', label: 'Proveedor', required: true },
          ...(state.settings[0].v4Enabled ? [purchaseCategoryField(state)] : []),
          ...(!cashierPurchase
            ? [
                {
                  name: 'from',
                  label: 'Origen de la compra',
                  type: 'select' as const,
                  required: true,
                  value: 'Medellín',
                  options: [
                    { value: 'Medellín', label: 'Medellín · crea envío' },
                    { value: 'Tarazá', label: 'Tarazá · recepción local' },
                  ],
                },
              ]
            : []),
          ...(!cashierPurchase && from === 'Tarazá' && state.settings[0].v4Enabled
            ? [{ name: 'alreadyHere', label: 'Ya está en el local', type: 'checkbox' as const, value: true }]
            : []),
          ...(!cashierPurchase
            ? [
                {
                  name: 'paidWith',
                  label: 'Pagado con (opcional)',
                  type: 'select' as const,
                  options: [
                    { value: 'treasury', label: 'Cuenta administrativa o caja principal' },
                    ...(cashAvailable ? [{ value: 'cash', label: 'Caja del turno' }] : []),
                  ],
                },
              ]
            : []),
          ...(paidWith === 'treasury'
            ? [
                {
                  name: 'locationId',
                  label: 'Caja o cuenta que pagó',
                  type: 'select' as const,
                  required: true,
                  options: app
                    .data!.state.locations.filter((x) => x.active)
                    .map((x) => ({ value: x.id, label: x.name })),
                },
              ]
            : []),
          { name: 'evidenceId', label: 'Soporte de compra', type: 'photo' },
          {
            name: 'notes',
            label: cashierPurchase ? 'Nota (obligatoria si no hay foto)' : 'Notas',
            type: 'textarea',
          },
        ]}
        onCancel={onClose}
        onValuesChange={(values) => {
          setPaidWith(values.paidWith);
          setFrom(values.from);
        }}
        onSubmit={async (v, items) => {
          const result = await app.run(
            'create_shipment',
            {
              ...v,
              ...(cashierPurchase && { from: 'Tarazá', alreadyHere: true, paidWith: 'cash' }),
              items,
            },
            { onlineOnly: true },
          );
          onClose();
          app.toast(result.message);
        }}
      />
    </Modal>
  );
}
function ReceiveDialog({ shipment, onClose }: { shipment: Shipment; onClose: () => void }) {
  const app = useApp(),
    list = articles(app.data!.state).filter((x) => !x.id.startsWith('liquid:') && !x.id.startsWith('cup:')),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <Modal title={`Recibir mercancía · ${shipment.supplier}`} onClose={onClose}>
      <p className="modal-intro">
        Registra lo que llegó antes de ver lo enviado. Deja en blanco los artículos que no llegaron en esta
        recepción. Los dañados se incluyen dentro del total recibido.
      </p>
      <form
        className="fields-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          const form = new FormData(e.currentTarget);
          try {
            const file = form.get('photo') as File;
            if (!file?.size) throw new Error('Adjunta una foto del estado de la mercancía.');
            const evidenceId = await app.photo(file),
              items: Record<string, number> = {},
              damaged: Record<string, number> = {};
            for (const item of list) {
              const v = form.get(`item:${item.id}`);
              if (v !== '') {
                items[item.id] = Number(v);
                damaged[item.id] = Number(form.get(`damage:${item.id}`) ?? 0);
              }
            }
            await app.run(
              'receive_shipment',
              { shipmentId: shipment.id, items, damaged, evidenceId, notes: form.get('notes') },
              { onlineOnly: true },
            );
            onClose();
            app.toast('Recepción registrada y cruzada contra el envío.');
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Artículo</th>
                <th>Total recibido</th>
                <th>De esos, dañados</th>
              </tr>
            </thead>
            <tbody>
              {list.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td>
                    <input
                      aria-label={`Recibido ${x.name}`}
                      name={`item:${x.id}`}
                      type="number"
                      min="0"
                      step="1"
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Dañado ${x.name}`}
                      name={`damage:${x.id}`}
                      type="number"
                      min="0"
                      step="1"
                      defaultValue="0"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <label className="field">
          <span>Foto de mercancía y estado *</span>
          <input name="photo" type="file" accept="image/*" capture="environment" required />
        </label>
        <label className="field">
          <span>Observaciones</span>
          <textarea name="notes" maxLength={1500} />
        </label>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? 'Guardando…' : 'Confirmar lo recibido'}
        </button>
      </form>
    </Modal>
  );
}
