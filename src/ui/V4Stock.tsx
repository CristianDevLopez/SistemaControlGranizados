import { useState } from 'react';
import { articles, stockBalances } from '../domain/engine.ts';
import { candies } from '../domain/v4-catalog.ts';
import { approvedSupplyCounts, supplyCoverage } from '../domain/supply-consumption.ts';
import { isConsumableSupply } from '../domain/supplies.ts';
import { duplicateSupplyIds } from '../domain/article-names.ts';
import { effectiveCounts } from '../domain/effective-counts.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, Panel, date } from './components.tsx';
export function V4Stock({ onCorrect, group }: { onCorrect: () => void; group?: string }) {
  const app = useApp(),
    { state } = app.data!;
  const [query, setQuery] = useState(''),
    [category, setCategory] = useState(group ?? 'all'),
    [count, setCount] = useState<string>(),
    [units, setUnits] = useState(false);
  const balances = stockBalances(state),
    candyIds = new Set(candies(state).map((c) => c.id));
  const matches = (id: string) =>
    category === 'all' ||
    (category === 'cups' &&
      (id.startsWith('cup:') || id.startsWith('package:') || ['nevera', 'coronita'].includes(id))) ||
    (category === 'liquid' && id.startsWith('liquid:')) ||
    (category === 'bags' && id.startsWith('sealed_bag:')) ||
    (category === 'coolers' && ['nevera', 'coronita'].includes(id)) ||
    (category === 'supplies' && id.startsWith('supply:') && !candyIds.has(id)) ||
    (category === 'candies' && (id.startsWith('candy_pack:') || candyIds.has(id)));
  const normalized = query
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  const duplicates = duplicateSupplyIds(state);
  const rows = articles(state).filter(
    (a) =>
      matches(a.id) &&
      (!duplicates.has(a.id) || Math.abs(balances[a.id] ?? 0) > 1e-9) &&
      (state.settings[0].v5?.activatedAt ? !candyIds.has(a.id) : !a.id.startsWith('candy_pack:')) &&
      a.name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .includes(normalized),
  );
  const candy = candies(state).find((c) => c.id === count);
  const showSupplyCoverage = category === 'all' || category === 'supplies';
  const globalCounts = showSupplyCoverage ? approvedSupplyCounts(state) : [];
  const counts = effectiveCounts(state);
  const today = new Date().toISOString();
  return (
    <Panel
      title="Saldos de inventario"
      action={
        <button className="button secondary" onClick={onCorrect}>
          Proponer corrección de inventario
        </button>
      }
    >
      <input
        className="search"
        aria-label="Buscar en todo el inventario"
        placeholder="Buscar en todo el inventario…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {!group && (
        <div className="tabs">
          {[
            ['all', 'Todos'],
            ['cups', 'Vasos'],
            ['liquid', 'Líquido'],
            ['bags', 'Bolsas selladas'],
            ['coolers', 'Neveras y coronitas'],
            ['supplies', 'Insumos'],
            ['candies', 'Dulces'],
          ].map(([id, label]) => (
            <button key={id} className={category === id ? 'active' : ''} onClick={() => setCategory(id)}>
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Artículo</th>
              <th>Saldo teórico</th>
              <th>Último conteo</th>
              <th>Variación desde el conteo</th>
              {showSupplyCoverage && <th>Consumo por semana</th>}
              {showSupplyCoverage && <th>Alcanza aproximadamente hasta</th>}
              <th>Unidad</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => {
              const supply = isConsumableSupply(state, a.id);
              const coverage =
                supply && showSupplyCoverage ? supplyCoverage(state, globalCounts, a.id) : undefined;
              const lastCount = counts.find(
                (c) => Object.hasOwn(c.items, a.id) && !c.supplyObservations?.[a.id]?.pending,
              );
              const counted = lastCount?.supplyObservations?.[a.id]?.corrected ?? lastCount?.items[a.id];
              return (
                <tr key={a.id}>
                  <th>
                    {a.name}
                    {duplicates.has(a.id) && <small>Insumo repetido, no usar</small>}
                  </th>
                  <td
                    className={
                      (balances[a.id] ?? 0) < 0 &&
                      (!candyIds.has(a.id) || state.settings[0].v5?.candyAlertsEnabled === true)
                        ? 'form-error'
                        : undefined
                    }
                  >
                    {Number((balances[a.id] ?? 0).toFixed(3))}
                    {a.id.startsWith('liquid:') && <small>Estimado</small>}
                  </td>
                  <td>
                    {lastCount ? (
                      <>
                        {counted}
                        <small>{date(lastCount.cutoffAt ?? lastCount.at)}</small>
                      </>
                    ) : (
                      'Sin conteo'
                    )}
                  </td>
                  <td>
                    {counted === undefined ? '—' : Number(((balances[a.id] ?? 0) - counted).toFixed(3))}
                  </td>
                  {showSupplyCoverage && (
                    <>
                      <td>
                        {coverage?.weekly === undefined
                          ? '—'
                          : coverage.weekly.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                      </td>
                      <td className={coverage?.until && coverage.until < today ? 'form-error' : undefined}>
                        {coverage?.until
                          ? new Date(coverage.until).toLocaleDateString('es-CO', {
                              timeZone: 'America/Bogota',
                            })
                          : '—'}
                        {coverage?.until && coverage.until < today && (
                          <small>Ya debió acabarse: revisar</small>
                        )}
                      </td>
                    </>
                  )}
                  <td>{a.unit}</td>
                  <td>
                    {!state.settings[0].v5?.activatedAt && candyIds.has(a.id) && (
                      <button
                        className="text-button"
                        onClick={() => {
                          setCount(a.id);
                          setUnits(false);
                        }}
                      >
                        Contar
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {candy && (
        <Modal title={'Contar ' + candy.name} onClose={() => setCount(undefined)}>
          {candy.unit === 'unidades' && (
            <label className="check-inline">
              <input type="checkbox" checked={units} onChange={(e) => setUnits(e.target.checked)} /> Contar la
              bolsa abierta por unidades
            </label>
          )}
          <FieldsForm
            key={String(units)}
            fields={[
              { name: 'bags', label: 'Bolsas cerradas', type: 'number', min: 0, value: 0, required: true },
              units
                ? {
                    name: 'units',
                    label: 'Unidades de la bolsa abierta',
                    type: 'number',
                    min: 0,
                    max: candy.perBag,
                    value: 0,
                    required: true,
                  }
                : {
                    name: 'fraction',
                    label: 'Bolsa abierta',
                    type: 'select',
                    value: '0',
                    options: [
                      { value: '0', label: 'Sin bolsa abierta' },
                      { value: '1', label: 'Llena' },
                      { value: '.75', label: '¾' },
                      { value: '.5', label: '½' },
                      { value: '.25', label: '¼' },
                      { value: '.05', label: 'Casi vacía (5 %)' },
                    ],
                  },
              { name: 'notes', label: 'Nota', type: 'textarea' },
            ]}
            onSubmit={async (values) => {
              await app.run('v4', {
                action: 'candy_count',
                article: candy.id,
                ...values,
                ...(!units ? { fraction: Number(values.fraction) } : {}),
              });
              setCount(undefined);
            }}
          />
        </Modal>
      )}
    </Panel>
  );
}
