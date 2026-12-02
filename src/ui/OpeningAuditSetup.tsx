import { useState } from 'react';
import { physicalArticles } from '../domain/engine.ts';
import { auditItemGroups, auditSelectionText } from '../domain/audit-selection.ts';
import { globalArticles } from '../domain/v5-inventory.ts';
import { useApp } from '../lib/store.tsx';
import { Modal } from './components.tsx';
export function OpeningAuditSetup({ onClose }: { onClose: () => void }) {
  const app = useApp(),
    { state } = app.data!,
    schedule = state.settings[0].nextOpeningAudit;
  const [preset, setPreset] = useState(
    schedule?.global ? 'global' : schedule?.mode === 'custom' ? 'custom' : 'default',
  );
  const [cash, setCash] = useState(schedule?.cash ?? false),
    [items, setItems] = useState<string[]>(schedule?.items ?? []),
    [onDate, setDate] = useState(schedule?.onDate ?? ''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const standard = physicalArticles(state).filter(
    (a) => !a.id.startsWith('supply:') && !a.id.startsWith('candy_pack:'),
  );
  const selected =
    preset === 'custom'
      ? items
      : preset === 'global'
        ? globalArticles(state)
            .filter((a) => !a.id.startsWith('liquid:'))
            .map((a) => a.id)
        : standard.map((a) => a.id);
  const countCash = preset === 'custom' ? cash : true;
  const toggle = (ids: string[], checked: boolean) =>
    setItems((old) => (checked ? [...new Set([...old, ...ids])] : old.filter((id) => !ids.includes(id))));
  return (
    <Modal title="Programar arqueo de apertura" onClose={onClose}>
      <form
        className="fields-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setError('');
          setBusy(true);
          try {
            if (!countCash && !selected.length) throw new Error('Selecciona al menos un ítem para contar.');
            const result = await app.run(
              'start_audit',
              {
                when: 'next_opening',
                mode: preset === 'custom' ? 'custom' : 'full',
                global: preset === 'global',
                cash: countCash,
                items: selected,
                payments: [],
                onDate,
              },
              { onlineOnly: true },
            );
            app.toast(result.message);
            onClose();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          Tipo de arqueo
          <select value={preset} onChange={(e) => setPreset(e.target.value)}>
            <option value="default">Predeterminado</option>
            <option value="global">Global</option>
            <option value="custom">Personalizado</option>
          </select>
        </label>
        {preset === 'custom' && (
          <>
            <fieldset>
              <legend>Efectivo</legend>
              <label className="check-inline">
                <input type="checkbox" checked={cash} onChange={(e) => setCash(e.target.checked)} />
                Contar efectivo
              </label>
            </fieldset>
            {auditItemGroups(state).map((g) => (
              <fieldset key={g.label}>
                <legend>{g.label}</legend>
                <label className="check-inline">
                  <input
                    type="checkbox"
                    checked={g.items.every((a) => items.includes(a.id))}
                    onChange={(e) =>
                      toggle(
                        g.items.map((a) => a.id),
                        e.target.checked,
                      )
                    }
                  />
                  Marcar todo · {g.label}
                </label>
                {g.items.map((a) => (
                  <label className="check-inline" key={a.id}>
                    <input
                      type="checkbox"
                      checked={items.includes(a.id)}
                      onChange={(e) => toggle([a.id], e.target.checked)}
                    />
                    {a.name}
                  </label>
                ))}
              </fieldset>
            ))}
          </>
        )}
        <p className="notice info">
          La próxima apertura contará:{' '}
          {auditSelectionText(state, { cash: countCash, items: selected, global: preset === 'global' }) ||
            'Selecciona qué contar.'}
        </p>
        <label className="field">
          Fecha de apertura (vacío para la próxima)
          <input type="date" value={onDate} onChange={(e) => setDate(e.target.value)} />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={onClose}>
            Volver
          </button>
          <button className="button primary" disabled={busy || !app.online}>
            Guardar programación
          </button>
        </div>
      </form>
    </Modal>
  );
}
