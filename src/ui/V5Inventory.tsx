import { tankZones } from '../domain/tank-levels.ts';
import { countExpectedAfterVoids } from '../domain/opening-void.ts';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import {
  globalArticles,
  machines,
  machineFractions,
  presentations,
  packageArticle,
  monthlyOrder,
  openBagFractions,
} from '../domain/v5-inventory.ts';
import { stockBalances } from '../domain/engine.ts';
import { candies } from '../domain/v4-catalog.ts';
import { liquidPerformance } from '../domain/liquid.ts';
import { hasPermission } from '../domain/access.ts';
import type { Shift } from '../domain/types.ts';
import { FieldsForm, Modal, Panel, money, date, type Field } from './components.tsx';

export function GlobalCountDialog({ shift, onClose }: { shift: Shift; onClose: () => void }) {
  const app = useApp(),
    { state } = app.data!;
  const previous =
    shift.v5GlobalStatus === 'approved'
      ? undefined
      : state.counts.find((c) => c.id === shift.v5GlobalCountIds?.at(-1));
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
  const fields: Field[] = [
    { name: 'cash', label: 'Efectivo contado', type: 'money', required: true, value: previous?.cash },
    ...globalArticles(state)
      .filter((a) => !a.id.startsWith('liquid:'))
      .map((a) => ({
        name: a.id,
        label: a.name + ' (' + a.unit + ')',
        type: 'number' as const,
        min: 0,
        step: '1',
        required: true,
        value: previous?.items[a.id],
        hint: previous ? 'Debería haber ' + (previous.expectedItems?.[a.id] ?? 0) : undefined,
      })),
    ...machines(state).map((m) => ({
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
    ...state.flavors
      .filter((flavor) => flavor.active)
      .map((flavor) => ({
        name: 'openBag:' + flavor.id,
        label: 'Bolsa abierta con resto · ' + flavor.name,
        type: 'select' as const,
        required: true,
        value: previous
          ? String((previous as CountWithV6Inventory).openBagLevels?.[flavor.id] ?? 0)
          : undefined,
        options: openBagFractions.map((fraction, index) => ({
          value: String(fraction),
          label: openBagLabels[index],
        })),
      })),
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
            items: Object.fromEntries(
              globalArticles(state)
                .filter((a) => !a.id.startsWith('liquid:'))
                .map((a) => [a.id, values[a.id]]),
            ),
            machineZones: Object.fromEntries(
              machines(state)
                .filter((m) => tankZones(m).length)
                .map((m) => [m.id, values['zone:' + m.id]]),
            ),
            machineLevels: Object.fromEntries(
              machines(state).map((m) => [m.id, Number(values['machine:' + m.id])]),
            ),
            openBagLevels: Object.fromEntries(
              state.flavors
                .filter((flavor) => flavor.active)
                .map((flavor) => [flavor.id, Number(values['openBag:' + flavor.id])]),
            ),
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
export function GlobalCountComparison({ countId }: { countId: string }) {
  const { state } = useApp().data!,
    count = state.counts.find((c) => c.id === countId)!;
  const shift = state.shifts.find((s) => s.id === count.shiftId),
    first = state.counts.find((c) => c.id === (count.globalBatchId ?? shift?.v5GlobalCountIds?.[0])) ?? count;
  const second = count.blindAttempt === 2 ? count : undefined;
  const matched = (c: typeof count) =>
    !c.difference && Object.values(c.differences ?? {}).every((n) => Math.abs(n) < 0.01);
  return (
    <div>
      <p>
        {matched(first)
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
                <td>{count.differences?.[id] ?? 0}</td>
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
export function GlobalCountExpected({ countId }: { countId: string }) {
  const { state } = useApp().data!,
    count = state.counts.find((c) => c.id === countId);
  if (!count) return null;
  const expected = countExpectedAfterVoids(state, count);
  const rows = [
    ...Object.entries(count.items).map(([id, value]) => ({
      id,
      name: count.itemLabels?.[id] ?? 'Artículo contado',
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
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Artículo</th>
            <th>Contado</th>
            <th>Esperado</th>
            <th>Diferencia</th>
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
              <td>{(r.value - r.expected).toLocaleString('es-CO', { maximumFractionDigits: 2 })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CandyPackages({ reportsOnly = false }: { reportsOnly?: boolean }) {
  const app = useApp(),
    { state, actor } = app.data!;
  const [opening, setOpening] = useState(false),
    [global, setGlobal] = useState(false);
  const shift = state.shifts.find((s) => s.status === 'open');
  const list = presentations(state).filter((p) => p.active),
    balances = stockBalances(state);

  return (
    <>
      <Panel title="Paquetes de dulces">
        {!state.settings[0].v5?.activatedAt && (
          <p>El seguimiento por paquetes comenzará al aprobar el arqueo global de referencia.</p>
        )}
        {!reportsOnly && actor.role === 'admin' && shift && (
          <button className="button secondary" onClick={() => setGlobal(true)}>
            Registrar arqueo global
          </button>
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
        {global && shift && <GlobalCountDialog shift={shift} onClose={() => setGlobal(false)} />}
      </Panel>
      {!reportsOnly && <SuggestedOrder />}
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

export function SuggestedOrder() {
  const { state, actor } = useApp().data!;
  const forecast = monthlyOrder(state, new Date().toISOString());
  return (
    <>
      {actor.role === 'admin' && (
        <Panel title="Pedido sugerido">
          {!forecast.length && (
            <p>Aprueba el arqueo de referencia para calcular el consumo y el pedido sugerido.</p>
          )}

          <p>
            Líquidos, vasos, paquetes de dulces e insumos. Consumo desde el arqueo de referencia, horizonte de
            31 días más entrega y reserva.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Grupo</th>
                  <th>Artículo</th>
                  <th>Saldo</th>
                  <th>Consumo diario</th>
                  <th>Días que alcanza</th>
                  <th>Pedido sugerido</th>
                </tr>
              </thead>
              <tbody>
                {forecast.map((row) => (
                  <tr key={row.id}>
                    <td>
                      {row.id.startsWith('liquid:') || row.id.startsWith('sealed_bag:')
                        ? 'Líquido'
                        : row.id.startsWith('cup:')
                          ? 'Vasos'
                          : row.id.startsWith('candy_pack:')
                            ? 'Dulces'
                            : 'Insumos'}
                    </td>
                    <th>{row.name}</th>
                    <td>{Number(row.balance.toFixed(2))}</td>
                    <td>{Number(row.daily.toFixed(3))}</td>
                    <td>{row.days === null ? 'Sin historial suficiente' : Number(row.days.toFixed(1))}</td>
                    <td>{row.suggested ?? 'Sin historial suficiente'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
