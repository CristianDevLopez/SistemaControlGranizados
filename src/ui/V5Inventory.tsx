import { tankZones } from '../domain/tank-levels.ts';
import { effectiveSupplyObservations } from '../domain/supply-consumption.ts';
import { purchaseAdjustedCount } from '../domain/expense-correction.ts';
import { countExpectedAfterVoids } from '../domain/opening-void.ts';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import {
  globalArticles,
  machines,
  machineFractions,
  presentations,
  packageArticle,
  openBagFractions,
} from '../domain/v5-inventory.ts';
import { stockBalances } from '../domain/engine.ts';
import { candies } from '../domain/v4-catalog.ts';
import { liquidPerformance } from '../domain/liquid.ts';
import { hasPermission } from '../domain/access.ts';
import type { Count, GlobalAuditReview, Request, Shift } from '../domain/types.ts';
import type { MachineConfig } from '../domain/v5-inventory.ts';
import { FieldsForm, Modal, Panel, money, date, type Field } from './components.tsx';

export function globalLevelFields(
  tanks: MachineConfig[],
  bags: { id: string; name: string }[],
  previous?: Count,
): Field[] {
  const machineLabels = new Map<number, string>([
    [0, 'Vacío'],
    [1 / 8, 'Casi vacío'],
    [0.25, '¼'],
    [1 / 3, '⅓'],
    [0.5, '½ · llenado máximo'],
    [2 / 3, 'Más de la mitad · revisar'],
  ]);
  const openBagLabels = [
    'No hay',
    'Menos de un cuarto',
    'Más de un cuarto',
    'Más o menos la mitad',
    'Más de la mitad',
    'Casi llena',
  ];
  return [
    ...tanks.map((m) => ({
      name: (tankZones(m).length ? 'zone:' : 'machine:') + m.id,
      label: 'Nivel estimado · ' + m.name + ' · ' + m.liters + ' L',
      type: 'select' as const,
      required: true,
      value: previous
        ? tankZones(m).length
          ? previous.tankReadings?.find((r) => r.machineId === m.id)?.zoneId
          : String(previous.machineLevels?.[m.id] ?? 0)
        : undefined,
      options: tankZones(m).length
        ? tankZones(m)
        : machineFractions.map((n, i) => ({
            value: String(n),
            label: (machineLabels.get(n) ?? String(n)) + ' · ' + Number((n * m.liters).toFixed(2)) + ' L',
          })),
    })),
    ...bags.map((flavor) => ({
      name: 'openBag:' + flavor.id,
      label: 'Bolsa abierta con resto · ' + flavor.name,
      type: 'select' as const,
      required: true,
      value: previous ? String(previous.openBagLevels?.[flavor.id] ?? 0) : undefined,
      options: openBagFractions.map((fraction, index) => ({
        value: String(fraction),
        label: openBagLabels[index],
      })),
    })),
  ];
}

export function globalLevelValues(
  tanks: MachineConfig[],
  bags: { id: string }[],
  values: Record<string, unknown>,
) {
  return {
    machineZones: Object.fromEntries(
      tanks.filter((tank) => tankZones(tank).length).map(({ id }) => [id, values['zone:' + id]]),
    ),
    machineLevels: Object.fromEntries(
      tanks.filter((tank) => !tankZones(tank).length).map(({ id }) => [id, Number(values['machine:' + id])]),
    ),
    openBagLevels: Object.fromEntries(bags.map(({ id }) => [id, Number(values['openBag:' + id])])),
  };
}

export function GlobalCountDialog({ shift, onClose }: { shift: Shift; onClose: () => void }) {
  const app = useApp(),
    { state } = app.data!;
  const previous =
    shift.v5GlobalStatus === 'approved'
      ? undefined
      : state.counts.find((c) => c.id === shift.v5GlobalCountIds?.at(-1));
  const tanks = machines(state),
    bags = state.flavors.filter((flavor) => flavor.active);
  const articles = globalArticles(state).filter((a) => !a.id.startsWith('liquid:'));
  const fields: Field[] = [
    { name: 'cash', label: 'Efectivo contado', type: 'money', required: true, value: previous?.cash },
    ...articles.map((a): Field => ({
      name: a.id,
      label: a.name + ' (' + a.unit + ')',
      type: 'number',
      min: 0,
      step: '1',
      required: true,
      value: previous?.items[a.id],
      hint: previous ? 'Debería haber ' + (previous.expectedItems?.[a.id] ?? 0) : undefined,
    })),
    ...globalLevelFields(tanks, bags, previous),
    { name: 'notes', label: 'Nota del conteo', type: 'textarea' },
  ];
  return (
    <Modal title={previous ? 'Segundo arqueo global' : 'Arqueo global a ciegas'} onClose={onClose}>
      <p>
        Cuenta todos los paquetes cerrados. Los paquetes abiertos de dulces quedan fuera del conteo. El nivel
        de cada tanque queda registrado como estimado.
      </p>
      {previous && <p>Debería haber {money(previous.expectedCash ?? 0)} en efectivo.</p>}
      <FieldsForm
        fields={fields}
        submit="Enviar arqueo"
        onSubmit={async (values) => {
          const result = await app.run('v4', {
            action: 'global_count',
            shiftId: shift.id,
            cash: values.cash,
            items: Object.fromEntries(articles.map((a) => [a.id, values[a.id]])),
            ...globalLevelValues(tanks, bags, values),
            notes: values.notes,
          });
          app.toast(result.message);
          onClose();
        }}
      />
    </Modal>
  );
}
type CountWithV6Inventory = {
  openBagLevels?: Record<string, number>;
  machineCapacities?: Record<string, number>;
};
function supplyObservation(observation?: import('../domain/supply-consumption.ts').SupplyObservation) {
  if (!observation) return undefined;
  if (observation.recounted) return 'Resuelto con el conteo de apertura';
  if (observation.recountAt && observation.pending) return 'Recuento pedido para la próxima apertura';
  return observation.kind === 'surplus'
    ? 'Más de lo esperado · +' + observation.quantity
    : 'Consumo de insumos · ' +
        observation.quantity +
        (observation.from ? ' · ' + date(observation.from) + ' al ' + date(observation.to) : '');
}

export function GlobalCountComparison({ countId }: { countId: string }) {
  const { state } = useApp().data!,
    count = purchaseAdjustedCount(
      state,
      state.counts.find((c) => c.id === countId)!,
    );
  const shift = state.shifts.find((s) => s.id === count.shiftId),
    originalFirst = state.counts.find((c) => c.id === (count.globalBatchId ?? shift?.v5GlobalCountIds?.[0])),
    first = originalFirst ? purchaseAdjustedCount(state, originalFirst) : count;
  const second = count.blindAttempt === 2 ? count : undefined;
  const supplyObservations = effectiveSupplyObservations(state, count);
  const hasSurplus = Object.values(supplyObservations).some(
    (observation) =>
      observation.kind === 'surplus' && observation.pending !== false && observation.corrected === undefined,
  );
  const matched = (c: typeof count) =>
    !c.difference && Object.values(c.differences ?? {}).every((n) => Math.abs(n) < 0.01);
  return (
    <div>
      <p>
        {hasSurplus
          ? 'Insumos con excedente por revisar'
          : matched(first)
            ? 'Cuadró en el primer conteo'
            : second && matched(second)
              ? 'Cuadró en el segundo conteo'
              : 'No cuadró'}
      </p>
      <p>
        Primer conteo: {date(first.at)}
        {second && <> · Segundo conteo: {date(second.at)}</>}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Artículo</th>
              <th>Primer conteo a ciegas</th>
              <th>Segundo conteo</th>
              <th>Debería haber</th>
              <th>Diferencia</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th>Efectivo</th>
              <td>{money(first.cash ?? 0)}</td>
              <td>{second ? money(second.cash ?? 0) : '—'}</td>
              <td>{money(count.expectedCash ?? 0)}</td>
              <td>{money(count.difference ?? 0)}</td>
            </tr>
            {Object.entries(count.items).map(([id, n]) => (
              <tr key={id}>
                <th>{count.itemLabels?.[id] ?? id}</th>
                <td>{first.items[id]}</td>
                <td>
                  {second ? n : '—'}
                  {second && n !== first.items[id] && <small>Cambio {n - first.items[id]}</small>}
                </td>
                <td>{count.expectedItems?.[id] ?? 0}</td>
                <td>{supplyObservation(supplyObservations[id]) ?? count.differences?.[id] ?? 0}</td>
              </tr>
            ))}
            {state.flavors
              .filter((flavor) => flavor.active)
              .map((flavor) => (
                <tr key={'openBag:' + flavor.id}>
                  <th>Bolsa abierta con resto · {flavor.name}</th>
                  <td>{openBagLabel((first as CountWithV6Inventory).openBagLevels?.[flavor.id] ?? 0)}</td>
                  <td>
                    {second
                      ? openBagLabel((second as CountWithV6Inventory).openBagLevels?.[flavor.id] ?? 0)
                      : '—'}
                  </td>
                  <td>—</td>
                  <td>—</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
function openBagLabel(fraction: number) {
  const labels = new Map(
    openBagFractions.map((value, index) => [
      value,
      [
        'No hay',
        'Menos de un cuarto',
        'Más de un cuarto',
        'Más o menos la mitad',
        'Más de la mitad',
        'Casi llena',
      ][index],
    ]),
  );
  return labels.get(fraction) ?? `${fraction}`;
}
export function GlobalCountExpected({
  countId,
  review,
}: {
  countId: string;
  review?: { editable: boolean; values?: GlobalAuditReview };
}) {
  const { state } = useApp().data!,
    count = state.counts.find((c) => c.id === countId);
  if (!count) return null;
  const supplyObservations = effectiveSupplyObservations(state, count);
  const expected = countExpectedAfterVoids(state, purchaseAdjustedCount(state, count));
  const rows = [
    ...Object.entries(count.items).map(([id, value]) => ({
      id,
      name: (count.itemLabels?.[id] ?? 'Artículo contado') + (id.startsWith('liquid:') ? ' (oz)' : ''),
      value,
      expected: expected[id] ?? 0,
    })),
    ...(count.cash === undefined
      ? []
      : [{ id: 'cash', name: 'Efectivo', value: count.cash, expected: count.expectedCash ?? 0 }]),
  ];
  const order = (id: string) =>
    id.startsWith('sealed_bag:')
      ? 0
      : id.startsWith('cup:') || id.startsWith('package:')
        ? 1
        : id === 'nevera'
          ? 2
          : id === 'coronita'
            ? 3
            : id === 'cash'
              ? 4
              : 5;
  rows.sort(
    (a, b) => Number(b.value !== b.expected) - Number(a.value !== a.expected) || order(a.id) - order(b.id),
  );
  const tanks = machines(state);
  const liters = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });
  const tankDetails = (count.tankReadings ?? []).map((reading) => {
    const tank = tanks.find(({ id }) => id === reading.machineId);
    const flavor = state.flavors.find(({ id }) => id === reading.flavorId);
    const zone = tank && tankZones(tank).find(({ value }) => value === reading.zoneId);
    const between = reading.zoneId.match(/^between:(\d+)$/);
    const firstMark = between ? Number(between[1]) + 1 : undefined;
    const level =
      zone?.label ??
      (firstMark
        ? `Entre raya ${firstMark} y ${firstMark + 1}`
        : reading.zoneId === 'below_minimum'
          ? 'Debajo de la raya 1 (mínimo)'
          : reading.zoneId === 'above_last'
            ? 'Encima de la última raya'
            : reading.zoneId === 'empty'
              ? 'Vacío'
              : liters.format(reading.liters) + ' L');
    return {
      id: reading.machineId,
      text: `${tank?.name ?? flavor?.name ?? 'Tanque'} · ${level} · ${liters.format(reading.ounces)} oz`,
    };
  });
  const bagDetails = Object.entries(count.openBagLevels ?? {}).map(([id, level]) => ({
    id,
    text: `Bolsa abierta con resto · ${state.flavors.find((flavor) => flavor.id === id)?.name ?? 'Sabor archivado'} · ${openBagLabel(level)}`,
  }));
  const readings = (tankDetails.length > 0 || bagDetails.length > 0) && (
    <ul>
      {tankDetails.map(({ id, text }) => (
        <li key={'tank:' + id}>{text}</li>
      ))}
      {bagDetails.map(({ id, text }) => (
        <li key={'bag:' + id}>{text}</li>
      ))}
    </ul>
  );
  return (
    <>
      {!review && readings}
      <div
        className={review ? 'table-wrap global-audit-table' : 'table-wrap'}
        {...(review && { tabIndex: 0, role: 'region', 'aria-label': 'Cantidades del arqueo' })}
      >
        <table>
          <thead>
            <tr>
              <th>Artículo</th>
              <th>Contado</th>
              <th>Esperado</th>
              <th>{review ? 'Diferencia original' : 'Diferencia'}</th>
              {review && <th>Conteo del admin</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <th>{r.name}</th>
                <td>
                  {r.id === 'cash'
                    ? money(r.value)
                    : r.value.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                </td>
                <td>
                  {r.id === 'cash'
                    ? money(r.expected)
                    : r.expected.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                </td>
                <td>
                  {supplyObservation(supplyObservations[r.id]) ??
                    (r.value - r.expected).toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                </td>
                {review && (
                  <td>
                    {review.editable ? (
                      <input
                        aria-label={'Conteo del admin · ' + r.name}
                        name={r.id === 'cash' ? 'cash' : 'item:' + r.id}
                        type="number"
                        defaultValue={r.value}
                        min={0}
                        max={r.id === 'cash' ? 1_000_000_000 : 1_000_000}
                        step={r.id.startsWith('liquid:') ? 'any' : 1}
                        autoComplete="off"
                      />
                    ) : r.id === 'cash' ? (
                      review.values?.cash === undefined ? (
                        '—'
                      ) : (
                        money(review.values.cash)
                      )
                    ) : (
                      (review.values?.items[r.id]?.toLocaleString('es-CO', { maximumFractionDigits: 2 }) ??
                      '—')
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {review && readings && (
        <details>
          <summary>Ver niveles originales de tanques y bolsas</summary>
          {readings}
        </details>
      )}
    </>
  );
}

export function GlobalAuditReviewDialog({
  count,
  request,
  canReview,
  onClose,
}: {
  count: Count;
  request: Request;
  canReview: boolean;
  onClose: () => void;
}) {
  const app = useApp();
  const { profiles } = app.data!;
  const [adjustInventory, setAdjustInventory] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const author = profiles.find(({ id }) => id === count.by)?.name;
  const organizer =
    count.requestedBy !== count.by && profiles.find(({ id }) => id === count.requestedBy)?.name;
  const reviewer = profiles.find(({ id }) => id === request.reviewedBy)?.name;
  return (
    <Modal title={canReview ? 'Revisar arqueo global' : 'Detalle del arqueo global'} onClose={onClose}>
      <form
        className="global-audit-review"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canReview || !app.online || saving) return;
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          const approve = submitter?.getAttribute('value') !== 'reject';
          const form = new FormData(event.currentTarget);
          const items = Object.fromEntries(
            [...form.entries()]
              .filter(
                ([key, value]) =>
                  key.startsWith('item:') && value !== '' && Number(value) !== count.items[key.slice(5)],
              )
              .map(([key, value]) => [key.slice(5), Number(value)]),
          );
          const cash = form.get('cash');
          setError('');
          setSaving(true);
          try {
            const result = await app.run(
              count.auditScope ? 'resolve_request' : 'v4',
              {
                action: 'global_review',
                requestId: request.id,
                approve,
                notes: form.get('notes'),
                ...(approve && {
                  adjustInventory,
                  items,
                  ...(cash !== null && cash !== '' && Number(cash) !== count.cash && { cash: Number(cash) }),
                  ...(adjustInventory && form.has('reference') && { reference: true }),
                }),
              },
              { onlineOnly: true },
            );
            app.toast(result.message);
            onClose();
          } catch (error) {
            setError((error as Error).message);
          } finally {
            setSaving(false);
          }
        }}
      >
        <p>
          {author ? 'Contado por ' + author + ' · ' : ''}
          {date(count.cutoffAt ?? count.at)}
        </p>
        {organizer && <p>Programado por {organizer}</p>}
        {canReview && (
          <p>Corrige las cantidades en la última columna y elige si aplicas los cambios al inventario.</p>
        )}
        <GlobalCountExpected
          countId={count.id}
          review={{ editable: canReview, values: request.globalAuditReview }}
        />
        {count.blindAttempt === 2 && (
          <details>
            <summary>Ver conteos anteriores</summary>
            <GlobalCountComparison countId={count.id} />
          </details>
        )}
        {canReview ? (
          <>
            <fieldset className="global-audit-options" disabled={saving}>
              <legend>Cómo confirmar</legend>
              <label className="check-field">
                <input
                  type="radio"
                  name="inventory"
                  checked={adjustInventory}
                  onChange={() => setAdjustInventory(true)}
                />
                Ajustar inventario
              </label>
              <label className="check-field">
                <input
                  type="radio"
                  name="inventory"
                  checked={!adjustInventory}
                  onChange={() => setAdjustInventory(false)}
                />
                Mantener el inventario actual
              </label>
            </fieldset>
            {adjustInventory && (
              <label className="check-field">
                <input type="checkbox" name="reference" />
                Elegir este arqueo como nueva referencia de inventario
              </label>
            )}
            <label className="field">
              Motivo de la revisión
              <textarea name="notes" required maxLength={1500} autoComplete="off" />
            </label>
            {!app.online && <p className="notice info">Conéctate para confirmar el arqueo.</p>}
            {error && (
              <p role="alert" className="notice danger">
                {error}
              </p>
            )}
            <div className="button-row">
              <button className="button primary" type="submit" disabled={saving || !app.online}>
                {saving
                  ? 'Guardando…'
                  : adjustInventory
                    ? 'Confirmar y ajustar inventario'
                    : 'Confirmar sin ajustar inventario'}
              </button>
              <button
                className="button secondary"
                type="submit"
                value="reject"
                disabled={saving || !app.online}
              >
                Rechazar arqueo
              </button>
            </div>
          </>
        ) : (
          <>
            {request.status === 'pending' && (
              <p>
                {count.auditScope
                  ? 'Debe confirmar un administrador que no haya programado ni contado este arqueo.'
                  : 'Debe confirmar otro administrador.'}
              </p>
            )}
            {request.globalAuditReview && (
              <p>
                {request.globalAuditReview.adjustInventory
                  ? 'Confirmado con ajuste de inventario'
                  : 'Confirmado sin ajustar inventario'}
                {reviewer ? ' · ' + reviewer : ''}
              </p>
            )}
            {request.resolutionNotes && <p>{request.resolutionNotes}</p>}
          </>
        )}
      </form>
    </Modal>
  );
}

export function CandyPackages({ reportsOnly = false }: { reportsOnly?: boolean }) {
  const app = useApp(),
    { state, actor } = app.data!;
  const [opening, setOpening] = useState(false);
  const shift = state.shifts.find((s) => s.status === 'open');
  const list = presentations(state).filter((p) => p.active),
    balances = stockBalances(state);

  return (
    <>
      <Panel title="Paquetes de dulces">
        {!state.settings[0].v5?.activatedAt && (
          <p>El seguimiento por paquetes comenzará al aprobar el arqueo global de referencia.</p>
        )}
        {!reportsOnly &&
          state.settings[0].v5?.activatedAt &&
          shift &&
          hasPermission(actor, 'inventory') &&
          (actor.role === 'admin' || shift.cashierId === actor.id) && (
            <button className="button primary" onClick={() => setOpening(true)}>
              Abrir paquetes de dulces
            </button>
          )}
        {opening && shift && (
          <Modal title="Abrir paquetes de dulces" onClose={() => setOpening(false)}>
            <FieldsForm
              fields={[
                {
                  name: 'presentationId',
                  label: 'Presentación',
                  type: 'select',
                  required: true,
                  options: list.map((p) => ({ value: p.id, label: p.name })),
                },
                {
                  name: 'count',
                  label: 'Cantidad de paquetes',
                  type: 'number',
                  min: 1,
                  max: 1000,
                  step: '1',
                  value: 1,
                  required: true,
                },
              ]}
              onSubmit={async (values) => {
                const result = await app.run('v4', {
                  action: 'open_candy',
                  shiftId: shift.id,
                  ...values,
                  count: Number(values.count ?? 1),
                });
                app.toast(result.message);
                setOpening(false);
              }}
            />
          </Modal>
        )}
        {actor.role === 'admin' && state.settings[0].v5?.activatedAt && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Presentación</th>
                  <th>Paquetes cerrados</th>
                  <th>Contenido por paquete</th>
                </tr>
              </thead>
              <tbody>
                {list.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>{balances[packageArticle(p.id)] ?? 0}</td>
                    <td>
                      {p.contents} {candies(state).find((c) => c.id === p.candyId)?.unit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {actor.role === 'admin' && state.settings[0].v5?.activatedAt && (
          <details>
            <summary>Rendimiento de paquetes abiertos</summary>
            <p>
              Las alertas requieren activación administrativa y al menos tres paquetes terminados del mismo
              dulce.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Dulce</th>
                    <th>Apertura</th>
                    <th>Contenido</th>
                    <th>Consumo registrado</th>
                    <th>Merma al terminar</th>
                  </tr>
                </thead>
                <tbody>
                  {state.bags
                    .filter((b) => b.candyLot && !b.voidedAt)
                    .map((b) => (
                      <tr key={b.id}>
                        <td>
                          {presentations(state).find((p) => p.id === b.candyLot!.presentationId)?.name ??
                            b.candyLot!.candyId}
                        </td>
                        <td>{date(b.openedAt)}</td>
                        <td>{b.ounces}</td>
                        <td>{b.candyLot!.sold ?? 'Paquete en uso'}</td>
                        <td>
                          {b.candyLot!.loss === undefined
                            ? 'Por medir'
                            : b.candyLot!.loss +
                              ' (' +
                              Math.round((100 * b.candyLot!.loss) / b.ounces) +
                              '%)'}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
        {!reportsOnly && actor.role === 'admin' && state.settings[0].v5?.activatedAt && (
          <LiquidPerformancePanel state={state} />
        )}
      </Panel>
    </>
  );
}

export function LiquidPerformancePanel({ state }: { state: import('../domain/types.ts').State }) {
  const rows = liquidPerformance(state);
  return (
    <details>
      <summary>Rendimiento de bolsas</summary>
      <p>
        Histórico por sabor desde la activación. Los intervalos limpios solo usan aperturas manuales no
        anuladas, de “Debajo del mínimo” a “Debajo del mínimo”, sin cruzar arqueos ni correcciones.
      </p>
      {rows.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sabor</th>
                <th>Bolsas abiertas</th>
                <th>Registradas en conteo</th>
                <th>Onzas vendidas</th>
                <th>Onzas por bolsa</th>
                <th>Intervalos limpios</th>
                <th>Teórico</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.flavorId}>
                  <th>{row.name}</th>
                  <td>{row.openedBags}</td>
                  <td>{row.countOpenedBags}</td>
                  <td>{row.sold.toFixed(2)} oz</td>
                  <td>{row.ouncesPerBag === null ? '—' : row.ouncesPerBag.toFixed(2) + ' oz'}</td>
                  <td>
                    {row.cleanIntervals.length
                      ? `${row.cleanIntervals.length} · ${row.cleanOuncesPerBag.toFixed(2)} oz`
                      : '—'}
                  </td>
                  <td>{row.theoreticalOunces.toFixed(2)} oz</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>Sin aperturas de bolsas desde la activación.</p>
      )}
    </details>
  );
}
