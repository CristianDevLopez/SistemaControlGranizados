import { api } from '../lib/api.ts';
import { useState, useEffect } from 'react';
import { useApp } from '../lib/store.tsx';
import { articles } from '../domain/engine.ts';
import { presentations } from '../domain/v5-inventory.ts';
import {
  lossPreview,
  lossQuoteInput,
  lossQuoteReady,
  lossReasons,
  type ReportedLoss,
} from '../domain/reported-loss.ts';
import { addDays, businessDay } from '../domain/business-date.ts';
import { date, FieldsForm, Modal, money, type Field } from './components.tsx';

const lossTimeFormat = new Intl.DateTimeFormat('es-CO', {
  timeZone: 'America/Bogota',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function ReportedLossTime({ loss }: { loss: ReportedLoss }) {
  const { actor } = useApp().data!;
  if (actor.role !== 'admin') return null;
  const center = loss.occurredAt ? Date.parse(loss.occurredAt) : undefined;
  if (center === undefined)
    return (
      <p>
        Hora reportada (Colombia) · {date(loss.from)} a {date(loss.until)}
      </p>
    );
  return (
    <>
      <p>Hora aproximada (Colombia) · {lossTimeFormat.format(center)}</p>
      <p>
        Revisar cámaras ±1 h · {lossTimeFormat.format(center - 3600000)} a{' '}
        {lossTimeFormat.format(center + 3600000)}
      </p>
    </>
  );
}

export function ReportLoss({ onClose }: { onClose: () => void }) {
  const app = useApp(),
    { state, actor } = app.data!;
  const [kind, setKind] = useState('served'),
    [mode, setMode] = useState('closed'),
    [values, setValues] = useState<Record<string, any>>({});
  let preview: ReturnType<typeof lossPreview> | undefined;
  try {
    preview = lossPreview(state, { ...values, kind, candyMode: mode }, new Date().toISOString());
  } catch {}
  type CostPreview = Pick<
    ReturnType<typeof lossPreview>,
    'estimatedCost' | 'costMissing' | 'photoRequired' | 'description'
  >;
  // Solo se consulta el costo cuando la pérdida tiene lo necesario, y no con cada letra de «¿Qué?».
  const quoteBody = lossQuoteInput(values, kind, mode);
  const quoteKey = JSON.stringify(quoteBody);
  const quoteReady = lossQuoteReady(quoteBody);
  const [quote, setQuote] = useState<{ key: string; value: CostPreview }>();
  useEffect(() => {
    if (actor.role === 'admin' || !app.online || !quoteReady) return;
    let alive = true;
    const timer = setTimeout(() => {
      void api<CostPreview>('loss-preview', JSON.parse(quoteKey))
        .then((value) => {
          if (alive) setQuote({ key: quoteKey, value });
        })
        .catch(() => {});
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [quoteKey, quoteReady, actor.role, app.online]);
  const costPreview = actor.role === 'admin' ? preview : quote?.key === quoteKey ? quote.value : undefined;
  const fields: Field[] = [
    {
      name: 'kind',
      label: '¿Qué se perdió?',
      type: 'select',
      required: true,
      value: kind,
      options: [
        ['served', 'Granizado servido'],
        ['open_bag', 'Bolsa abierta'],
        ['sealed_bag', 'Bolsa sellada'],
        ['cups', 'Vasos vacíos'],
        ['candy', 'Dulces'],
        ['other', 'Otro'],
      ].map(([value, label]) => ({ value, label })),
    },
  ];
  if (kind === 'served')
    fields.push({
      name: 'flavorIds',
      label: 'Sabores (uno o dos)',
      type: 'multiselect',
      options: state.flavors.filter((f) => f.active).map((f) => ({ value: f.id, label: f.name })),
    });
  if (['open_bag', 'sealed_bag'].includes(kind))
    fields.push({
      name: 'flavorId',
      label: 'Sabor',
      type: 'select',
      required: true,
      options: state.flavors.filter((f) => f.active).map((f) => ({ value: f.id, label: f.name })),
    });
  if (['served', 'cups'].includes(kind))
    fields.push({
      name: 'sizeId',
      label: 'Tamaño',
      type: 'select',
      required: true,
      options: state.sizes.filter((s) => s.active).map((s) => ({ value: s.id, label: s.name })),
    });
  if (kind === 'served')
    fields.push(
      { name: 'withCandy', label: 'Tenía dulces', type: 'checkbox' },
      {
        name: 'keptCup',
        label: 'Se conservó el vaso',
        type: 'checkbox',
        hint: 'Se botó el líquido (y los dulces) y se volvió a servir en el mismo vaso: solo se pierde lo que se botó.',
      },
    );
  if (kind === 'open_bag')
    fields.push({
      name: 'fraction',
      label: 'Fracción perdida',
      type: 'select',
      required: true,
      options: [
        ['0.125', 'Un poco (⅛)'],
        ['0.25', 'Un cuarto'],
        ['0.5', 'La mitad'],
        ['0.875', 'Casi toda (⅞)'],
      ].map(([value, label]) => ({ value, label })),
    });
  if (kind === 'candy')
    fields.push(
      {
        name: 'presentationId',
        label: 'Presentación',
        type: 'select',
        required: true,
        options: presentations(state).map((p) => ({ value: p.id, label: p.name })),
      },
      {
        name: 'candyMode',
        label: 'Qué cantidad',
        type: 'select',
        value: 'closed',
        options: [
          { value: 'closed', label: 'Paquetes cerrados' },
          { value: 'loose', label: 'Dulce suelto' },
        ],
      },
    );
  if (kind === 'other')
    fields.push(
      { name: 'what', label: '¿Qué?', required: true },
      {
        name: 'article',
        label: 'Artículo',
        type: 'select',
        required: true,
        options: articles(state).map((a) => ({ value: a.id, label: a.name })),
      },
    );
  if (kind !== 'open_bag')
    fields.push({
      name: 'quantity',
      label: kind === 'candy' && mode === 'loose' ? 'Cantidad suelta' : 'Cantidad',
      type: 'number',
      value: 1,
      min: kind === 'other' || (kind === 'candy' && mode === 'loose') ? 0.001 : 1,
      step: kind === 'other' || (kind === 'candy' && mode === 'loose') ? '.001' : '1',
      required: true,
    });
  fields.push({
    name: 'reasonType',
    label: 'Motivo',
    type: 'select',
    required: true,
    options: lossReasons(kind, values.article),
  });
  const otherReason = values.reasonType === 'Otro';
  // AC-06: la foto es obligatoria; si no hay foto, la nota lo es. La hora aproximada, siempre.
  const noPhoto = values.noPhoto === true;
  fields.push(
    {
      name: 'day',
      label: 'Fecha de la pérdida',
      type: 'select',
      value: 'today',
      required: true,
      options: [
        { value: 'today', label: 'Hoy' },
        { value: 'yesterday', label: 'Ayer' },
      ],
    },
    { name: 'occurredTime', label: 'Hora aproximada de lo sucedido', type: 'time', required: true },
    ...(noPhoto
      ? []
      : [{ name: 'evidenceId', label: 'Foto obligatoria', type: 'photo', required: true } as Field]),
    {
      name: 'noPhoto',
      label: 'No hay foto',
      type: 'checkbox',
      hint: 'Si no se pudo tomar la foto, cuéntalo en la nota.',
    },
    {
      name: 'notes',
      label: otherReason ? 'Nota del motivo' : noPhoto ? 'Nota (obligatoria sin foto)' : 'Nota (opcional)',
      type: 'textarea',
      required: otherReason || noPhoto,
    },
  );
  return (
    <Modal title="Reportar pérdida" onClose={onClose}>
      <p>Cuéntanos qué pasó y a qué hora, más o menos. Un administrador revisará el reporte.</p>
      {costPreview && (
        <p role="status">
          Costo estimado al precio de compra: {money(Math.round(costPreview.estimatedCost))}
          {costPreview.costMissing ? ' · Hay costos pendientes.' : ''}
        </p>
      )}
      <FieldsForm
        fields={fields}
        submit="Enviar reporte"
        onCancel={onClose}
        onValuesChange={(v) => {
          setValues(v);
          setKind(v.kind);
          setMode(v.candyMode ?? 'closed');
        }}
        onSubmit={async ({ day, noPhoto: without, evidenceId, ...v }) => {
          const at = new Date().toISOString();
          const loss = {
            ...v,
            ...(without ? {} : { evidenceId }),
            quantity: v.quantity ?? 1,
            occurredOn: addDays(businessDay(at), day === 'yesterday' ? -1 : 0),
          };
          await app.run('report_damage', { loss }, { at });
          app.toast(
            app.online ? 'Pérdida registrada para revisión.' : 'Pérdida guardada. Pendiente de sincronizar.',
          );
          onClose();
        }}
      />
    </Modal>
  );
}
