import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import {
  globalArticles,
  machines,
  machineFractions,
  presentations,
  packageArticle,
  monthlyOrder,
} from '../domain/v5-inventory.ts';
import { stockBalances } from '../domain/engine.ts';
import { candies } from '../domain/v4-catalog.ts';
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
  const labels = ['Vacío o casi vacío', '¼', '⅓', '½', '⅔', '¾', 'Completo'];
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
      name: 'machine:' + m.id,
      label: 'Nivel estimado · ' + m.name + ' · ' + m.liters + ' L',
      type: 'select' as const,
      required: true,
      value: previous ? String(previous.machineLevels?.[m.id] ?? 0) : undefined,
      options: machineFractions.map((n, i) => ({
        value: String(n),
        label: labels[i] + ' · ' + Number((n * m.liters).toFixed(2)) + ' L',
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
            machineLevels: Object.fromEntries(
              machines(state).map((m) => [m.id, Number(values['machine:' + m.id])]),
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
          </tbody>
        </table>
      </div>
    </div>
  );
}
export function CandyPackages() {
  const app = useApp(),
    { state, actor } = app.data!;
  const [opening, setOpening] = useState(false),
    [global, setGlobal] = useState(false);
  const shift = state.shifts.find((s) => s.status === 'open');
  const list = presentations(state).filter((p) => p.active),
    balances = stockBalances(state);
  const forecast = monthlyOrder(state, new Date().toISOString());
  return (
    <Panel title="Paquetes de dulces">
      {!state.settings[0].v5?.activatedAt && (
        <p>El seguimiento por paquetes comenzará al aprobar el arqueo global de referencia.</p>
      )}
      {actor.role === 'admin' && shift && (
        <button className="button secondary" onClick={() => setGlobal(true)}>
          Registrar arqueo global
        </button>
      )}
      {state.settings[0].v5?.activatedAt &&
        shift &&
        hasPermission(actor, 'inventory') &&
        (actor.role === 'admin' || shift.cashierId === actor.id) && (
          <button className="button primary" onClick={() => setOpening(true)}>
            Abrir paquete de dulce
          </button>
        )}
      {opening && shift && (
        <Modal title="Abrir paquete de dulce" onClose={() => setOpening(false)}>
          <FieldsForm
            fields={[
              {
                name: 'presentationId',
                label: 'Presentación',
                type: 'select',
                required: true,
                options: list.map((p) => ({ value: p.id, label: p.name })),
              },
            ]}
            onSubmit={async (values) => {
              const result = await app.run('v4', { action: 'open_candy', shiftId: shift.id, ...values });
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
                          : b.candyLot!.loss + ' (' + Math.round((100 * b.candyLot!.loss) / b.ounces) + '%)'}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {actor.role === 'admin' && forecast.length > 0 && (
        <details>
          <summary>Pedido sugerido mensual</summary>
          <p>Consumo desde el arqueo de referencia, horizonte de 31 días más entrega y reserva.</p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Artículo</th>
                  <th>Saldo</th>
                  <th>Consumo diario</th>
                  <th>Pedido sugerido</th>
                </tr>
              </thead>
              <tbody>
                {forecast.map((row) => (
                  <tr key={row.id}>
                    <th>{row.name}</th>
                    <td>{Number(row.balance.toFixed(2))}</td>
                    <td>{Number(row.daily.toFixed(3))}</td>
                    <td>{row.suggested ?? 'Sin historial suficiente'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {global && shift && <GlobalCountDialog shift={shift} onClose={() => setGlobal(false)} />}
    </Panel>
  );
}
