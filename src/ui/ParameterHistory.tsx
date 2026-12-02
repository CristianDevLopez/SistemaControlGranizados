import { useEffect, useState } from 'react';
import { loadHistory, type HistoryPage } from '../lib/history.ts';
import { Difference } from './ChangeLog.tsx';
import { Panel, date } from './components.tsx';
import { useApp } from '../lib/store.tsx';
export function ParameterHistory() {
  const { profiles } = useApp().data!;
  const [page, setPage] = useState<HistoryPage>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async (before?: number) => {
    setBusy(true);
    setError('');
    try {
      const next = await loadHistory(before);
      setPage((old) =>
        before && old
          ? {
              ...next,
              parameters: [...old.parameters, ...next.parameters],
              audit: [...old.audit, ...next.audit],
            }
          : next,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    loadHistory()
      .then((value) => {
        if (active) setPage(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : { value };
  return (
    <Panel title="Histórico de configuración">
      {page?.parameters.map((row) => (
        <details key={row.id}>
          <summary>
            Versión {row.version} · {date(row.at)} ·{' '}
            {profiles.find((p) => p.id === row.by)?.name ?? 'Configuración inicial'}
          </summary>
          <Difference change={{ before: record(row.before), after: record(row.after) }} />
        </details>
      ))}
      {!page && !error && <p>Cargando historial…</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {page?.nextBefore !== undefined && (
        <button className="button secondary" disabled={busy} onClick={() => void load(page.nextBefore)}>
          Cargar registros anteriores
        </button>
      )}
    </Panel>
  );
}
