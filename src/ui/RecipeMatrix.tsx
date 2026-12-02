import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { candies, candyRecipe, additionRecipe } from '../domain/v4-catalog.ts';
import { configuredAdditions } from '../domain/additions.ts';
import { businessDay } from '../domain/business-date.ts';
import { COOLER_SIZE_ID } from '../domain/initial.ts';
import { Panel } from './components.tsx';
export function RecipeMatrix() {
  const app = useApp();
  const { state } = app.data!;
  const columns = candies(state).filter((c) => c.active !== false);
  const rows = [
    ...state.sizes.map((s) => ({
      key: s.id,
      name: s.name,
      sizeId: s.id,
      additionId: undefined as string | undefined,
      recipe: candyRecipe(state, s.id),
      ounces: s.ounces,
    })),
    ...configuredAdditions(state.settings[0].candyPrices, true).map((a) => ({
      key: a.id,
      name: 'Adición: ' + a.name,
      sizeId: undefined as string | undefined,
      additionId: a.id,
      recipe: additionRecipe(state, a.id),
      ounces: -1,
    })),
  ];
  const [values, setValues] = useState<Record<string, Record<string, string>>>(() =>
    Object.fromEntries(
      rows.map((r) => [r.key, Object.fromEntries(columns.map((c) => [c.id, String(r.recipe[c.id] ?? 0)]))]),
    ),
  );
  const [effectiveOn, setEffective] = useState(businessDay());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Panel title="Dulces por vaso">
      <p>Las cantidades son consumo por venta. Otro administrador aprueba la tabla y su fecha de vigencia.</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const result = await app.run('v4', {
              action: 'recipe_matrix',
              effectiveOn,
              rows: rows.map((r) => ({
                sizeId: r.sizeId,
                additionId: r.additionId,
                recipe: Object.fromEntries(
                  columns.map((c) => [c.id, Number(values[r.key]?.[c.id] ?? r.recipe[c.id] ?? 0)]),
                ),
              })),
            });
            app.toast(result.message);
          } catch (failure) {
            setError((failure as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tamaño o adición</th>
                {columns.map((c) => (
                  <th key={c.id}>
                    {c.name} ({c.unit})
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <th>{r.name}</th>
                  {columns.map((c) => (
                    <td key={c.id}>
                      <input
                        aria-label={r.name + ' · ' + c.name}
                        type="number"
                        min="0"
                        max="1000000"
                        step="0.01"
                        required
                        value={values[r.key]?.[c.id] ?? String(r.recipe[c.id] ?? 0)}
                        onChange={(e) =>
                          setValues((v) => ({ ...v, [r.key]: { ...v[r.key], [c.id]: e.target.value } }))
                        }
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <label className="field">
          Vigente desde
          <input
            type="date"
            required
            min={businessDay()}
            value={effectiveOn}
            onChange={(e) => setEffective(e.target.value)}
          />
        </label>
        <div className="button-row">
          <button
            type="button"
            className="button secondary"
            onClick={() =>
              setValues((v) => {
                const next = structuredClone(v);
                for (const r of rows.filter((r) => r.sizeId)) {
                  const cooler = r.key === COOLER_SIZE_ID;
                  for (const c of columns) {
                    let n: number | undefined;
                    if (c.id === 'supply:minichicles') n = cooler ? 6 : r.ounces === 24 ? 2 : 1;
                    if (c.id === 'supply:gomas-gusanitos') n = cooler ? 12 : r.ounces >= 20 ? 3 : 2;
                    if (['supply:cintas', 'supply:bombones'].includes(c.id)) n = cooler ? 6 : 1;
                    if (n !== undefined) (next[r.key] ??= {})[c.id] = String(n);
                  }
                }
                return next;
              })
            }
          >
            Cargar valores solicitados
          </button>
          <button className="button primary" disabled={busy || !app.online}>
            Proponer tabla de recetas
          </button>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Panel>
  );
}
