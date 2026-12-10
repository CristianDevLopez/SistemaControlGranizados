import { useState } from 'react';
import { articles } from '../domain/engine.ts';
import type { Request } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal } from './components.tsx';

export function SupplySurplusReview({ request, readOnly = false }: { request: Request; readOnly?: boolean }) {
  const app = useApp();
  const { state, actor } = app.data!;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const surplus = request.supplySurplus;
  if (!surplus) return null;
  const article = articles(state).find((item) => item.id === surplus.article);
  const save = async (decision: string, values: Record<string, unknown> = {}) => {
    const result = await app.run('v4', {
      action: 'resolve_supply_surplus',
      requestId: request.id,
      decision,
      ...values,
    });
    app.toast(result.message);
  };
  const submit = async (decision: 'accept' | 'recount') => {
    setBusy(true);
    setError('');
    try {
      await save(decision);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const disabled = !app.online || busy;
  return (
    <>
      <p>
        {article?.name ?? surplus.article} · +{surplus.quantity} {article?.unit}
      </p>
      {surplus.recountAt && request.status === 'pending' && <p>Recuento pedido para la próxima apertura.</p>}
      {request.status !== 'pending' && <p>{request.resolutionNotes}</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!readOnly && request.status === 'pending' && actor.role === 'admin' && (
        <div className="button-row">
          <button
            type="button"
            className="button secondary"
            disabled={disabled}
            onClick={() => void submit('accept')}
          >
            Está bien
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={disabled}
            onClick={() => setEditing(true)}
          >
            Corregir el conteo
          </button>
          {!surplus.recountAt && (
            <button
              type="button"
              className="button secondary"
              disabled={disabled}
              onClick={() => void submit('recount')}
            >
              Pedir conteo
            </button>
          )}
        </div>
      )}
      {editing && (
        <Modal title="Corregir el conteo" onClose={() => setEditing(false)}>
          <FieldsForm
            fields={[
              { name: 'counted', label: 'Cantidad contada', type: 'number', min: 0, required: true },
              { name: 'notes', label: 'Nota', type: 'textarea', required: true },
            ]}
            onCancel={() => setEditing(false)}
            onSubmit={async (values) => {
              await save('correct', values);
              setEditing(false);
            }}
          />
        </Modal>
      )}
    </>
  );
}
