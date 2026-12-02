import { businessDay } from '../domain/business-date.ts';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { machines, isGlobalCountApproved, type MachineConfig } from '../domain/v5-inventory.ts';
import { Panel, Modal } from './components.tsx';
export function TankSettings() {
  const app = useApp(),
    { state } = app.data!;
  const list = machines(state);
  const [editing, setEditing] = useState<string>(),
    [draft, setDraft] = useState(list),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [effectiveOn, setEffectiveOn] = useState('');
  const pending =
    state.requests.some(
      (r) =>
        r.status === 'pending' &&
        r.change?.command.payload.action === 'inventory_configure' &&
        r.change.command.payload.machines,
    ) || state.settings[0].v5?.scheduledCatalog?.some((q) => q.payload.machines);
  const update = (id: string, key: keyof MachineConfig, value: unknown) =>
    setDraft((old) => old.map((m) => (m.id === id ? { ...m, [key]: value } : m)));
  const propose = async (rows: MachineConfig[], date = effectiveOn) => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run('v4', {
        action: 'inventory_configure',
        machines: rows,
        effectiveOn: date || undefined,
      });
      app.toast(result.message);
      setEditing(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="Tanques">
      {pending && <p role="status">Hay un cambio de tanques esperando aprobación</p>}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <button
        className="button secondary"
        disabled={!!pending}
        onClick={() => {
          setDraft(list);
          setEditing('all');
        }}
      >
        Editar todos los tanques
      </button>
      {(!state.settings[0].v5?.machines?.length || list.some((m) => m.liters !== 12)) && (
        <button
          className="button secondary"
          disabled={!!pending || busy}
          onClick={() =>
            void propose(
              list.map((m) => ({ ...m, liters: 12, minLiters: 1.5, maxLiters: 6, marks: [] })),
              '2026-12-01',
            )
          }
        >
          Proponer los tanques de 12 L
        </button>
      )}
      {list.map((m) => (
        <div className="list-row" key={m.id}>
          <span>
            {m.name} · {m.liters} L · mínimo {m.minLiters} L · máximo {m.maxLiters} L
            {m.marks?.length ? ' · Rayas: ' + m.marks.join(' · ') : ''}
          </span>
          <button
            className="button secondary"
            disabled={!!pending}
            onClick={() => {
              setDraft(list);
              setEditing(m.id);
            }}
          >
            Editar
          </button>
        </div>
      ))}
      {state.counts
        .filter(
          (c) =>
            isGlobalCountApproved(state, c) &&
            businessDay(c.cutoffAt ?? c.at) === '2026-12-01' &&
            Object.values(c.machineCapacities ?? {}).some((n) => n !== 12) &&
            !state.stock.some((m) => m.reason === 'tank_capacity_correction' && m.referenceId === c.id),
        )
        .map((c) => (
          <button
            key={c.id}
            className="button secondary"
            onClick={async () => {
              try {
                const r = await app.run('v4', { action: 'tank_capacity_correction', countId: c.id });
                app.toast(r.message);
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Proponer corrección del arqueo de referencia
          </button>
        ))}
      {editing && (
        <Modal
          title={editing === 'all' ? 'Editar todos los tanques' : 'Configurar tanque'}
          onClose={() => setEditing(undefined)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void propose(draft);
            }}
          >
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Nombre</th>
                    <th>Sabor</th>
                    <th>Capacidad (L)</th>
                    <th>Mínimo (L)</th>
                    <th>Máximo (L)</th>
                    <th>Rayas (litros)</th>
                  </tr>
                </thead>
                <tbody>
                  {draft
                    .filter((m) => editing === 'all' || m.id === editing)
                    .map((m) => (
                      <tr key={m.id}>
                        <td>
                          <input
                            aria-label={'Nombre · ' + m.name}
                            value={m.name}
                            required
                            onChange={(e) => update(m.id, 'name', e.target.value)}
                          />
                        </td>
                        <td>
                          <select
                            aria-label={'Sabor · ' + m.name}
                            value={m.flavorId}
                            onChange={(e) => update(m.id, 'flavorId', e.target.value)}
                          >
                            {state.flavors
                              .filter((f) => f.active)
                              .map((f) => (
                                <option key={f.id} value={f.id}>
                                  {f.name}
                                </option>
                              ))}
                          </select>
                        </td>
                        {(['liters', 'minLiters', 'maxLiters'] as const).map((k) => (
                          <td key={k}>
                            <input
                              aria-label={
                                { liters: 'Capacidad', minLiters: 'Mínimo', maxLiters: 'Máximo' }[k] +
                                ' · ' +
                                m.name
                              }
                              type="number"
                              min="0.1"
                              step="0.01"
                              required
                              value={m[k] ?? ''}
                              disabled={k !== 'liters' && !!m.marks?.length}
                              onChange={(e) => update(m.id, k, Number(e.target.value))}
                            />
                          </td>
                        ))}
                        <td>
                          <input
                            aria-label={'Rayas · ' + m.name}
                            defaultValue={m.marks?.join('; ')}
                            placeholder="1,5; 3; 4,5; 6"
                            onChange={(e) => {
                              const marks = e.target.value.trim()
                                ? e.target.value.split(/[;·]+/).map((n) => Number(n.trim().replace(',', '.')))
                                : [];
                              setDraft((old) =>
                                old.map((x) =>
                                  x.id === m.id
                                    ? {
                                        ...x,
                                        marks,
                                        ...(marks.length
                                          ? { minLiters: marks[0], maxLiters: marks.at(-1) }
                                          : {}),
                                      }
                                    : x,
                                ),
                              );
                            }}
                          />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            <p>
              Separa las rayas con punto y coma. La primera marca el mínimo y la última el llenado máximo.
            </p>
            <label>
              Vigente desde
              <input type="date" value={effectiveOn} onChange={(e) => setEffectiveOn(e.target.value)} />
            </label>
            <button className="button primary" disabled={busy || !!pending}>
              Enviar propuesta
            </button>
          </form>
        </Modal>
      )}
    </Panel>
  );
}
