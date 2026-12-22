import { PurchaseSettingsPanel } from './PurchaseSettingsPanel.tsx';
import { TankSettings } from './TankSettings.tsx';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { candies } from '../domain/v4-catalog.ts';
import { duplicateSupplyIds } from '../domain/article-names.ts';
import {
  machines,
  presentations,
  isGlobalCountApproved,
  inventoryReferenceEffects,
} from '../domain/v5-inventory.ts';
import { FieldsForm, Modal, Panel, type Field } from './components.tsx';
export function V5InventorySettings({
  section = 'all',
}: {
  section?: 'all' | 'reference' | 'tanks' | 'presentations' | 'forecast' | 'tolerances' | 'morning';
}) {
  const app = useApp(),
    { state } = app.data!,
    config = state.settings[0].v5 ?? {};
  // Se calcula una vez por render, no una vez por insumo de la lista.
  const duplicates = duplicateSupplyIds(state);
  const [form, setForm] = useState<{
    title: string;
    fields: Field[];
    submit: (v: Record<string, any>) => Promise<unknown>;
  }>();
  const machineList = machines(state);
  return (
    <>
      {(section === 'all' || section === 'reference') && (
        <Panel title="Referencia de inventario">
          {(config.scheduledCatalog ?? []).map((item) => (
            <p key={item.id}>
              Cambio de{' '}
              {['recipe', 'recipe_matrix'].includes(String(item.payload.action))
                ? 'receta'
                : item.payload.action === 'inventory_configure'
                  ? 'medidas de inventario'
                  : 'dulce'}{' '}
              aprobado · vigente desde{' '}
              {new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium' }).format(
                new Date(item.effectiveAt),
              )}
            </p>
          ))}
          <div className="notice warning">
            <strong>Cambiar la referencia es una decisión grande</strong>
            <p>{inventoryReferenceEffects} Necesita la aprobación de otro administrador.</p>
          </div>
          <FieldsForm
            fields={[
              {
                name: 'countId',
                label: 'Arqueo global aprobado',
                type: 'select',
                required: true,
                options: state.counts
                  .filter((c) => isGlobalCountApproved(state, c))
                  .map((c) => ({
                    value: c.id,
                    label: new Intl.DateTimeFormat('es-CO', {
                      timeZone: 'America/Bogota',
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    }).format(new Date(c.at)),
                  })),
              },
              {
                name: 'confirm',
                label: 'Entiendo lo que reinicia',
                type: 'checkbox',
                required: true,
              },
            ]}
            submit="Proponer referencia"
            onSubmit={async (values) => {
              const result = await app.run('v4', { action: 'inventory_reference', countId: values.countId });
              app.toast(result.message);
            }}
          />
        </Panel>
      )}
      {['all', 'forecast', 'tolerances', 'morning'].includes(section) && (
        <Panel
          title={
            section === 'forecast'
              ? 'Plazos del pedido'
              : section === 'morning'
                ? 'Lectura de la mañana'
                : 'Tolerancias y avisos'
          }
        >
          <FieldsForm
            fields={
              [
                {
                  name: 'bagLossOunces',
                  label: 'Merma de líquido por bolsa (oz)',
                  type: 'number',
                  step: '.01',
                  min: 0,
                  value: config.bagLossOunces ?? 2.9,
                  required: true,
                },
                {
                  name: 'deliveryDays',
                  label: 'Días de entrega desde Medellín',
                  type: 'number',
                  min: 0,
                  value: config.deliveryDays ?? 0,
                  required: true,
                },
                {
                  name: 'safetyDays',
                  label: 'Días de inventario de seguridad',
                  type: 'number',
                  min: 0,
                  value: config.safetyDays ?? 0,
                  required: true,
                },
                {
                  name: 'liquidAlertToleranceOunces',
                  label: 'Tolerancia de avisos de líquido (oz)',
                  type: 'number',
                  min: 0,
                  step: '.1',
                  value: config.liquidAlertToleranceOunces ?? 40,
                  required: true,
                },
                // E1-05: sin "Umbral de media bolsa para aviso (oz)". Solo lo usaba el aviso "Falta líquido
                // al abrir bolsa". Además su valor por defecto (bolsa / 2) tiene más de un decimal y el
                // campo solo acepta uno, así que el navegador no dejaba guardar esta sección.
                {
                  name: 'liquidAlertSealedCountOunces',
                  label: 'Diferencia para contar bolsas selladas (oz)',
                  type: 'number',
                  min: 0,
                  max: 10000,
                  step: '.1',
                  value: config.liquidAlertSealedCountOunces ?? 150,
                  required: true,
                },
                {
                  name: 'cupPackageHintMargin',
                  label: 'Margen de la pista de paquetes (vasos)',
                  type: 'number',
                  min: 0,
                  max: state.settings[0].cupPackageUnits,
                  step: '1',
                  value: config.cupPackageHintMargin ?? 3,
                  required: true,
                },
                {
                  name: 'candyAlertsEnabled',
                  label: 'Activar alertas de dulces después de revisar el histórico',
                  type: 'checkbox',
                  value: config.candyAlertsEnabled ?? false,
                },
                {
                  name: 'askPreviousBagEmpty',
                  label: 'Al abrir bolsa, preguntar si la anterior quedó vacía (para calibrar)',
                  type: 'checkbox',
                  value: config.askPreviousBagEmpty ?? false,
                },
                {
                  name: 'morningReadingsEnabled',
                  label: 'Pedir lectura de tanques en la apertura',
                  type: 'checkbox',
                  value: config.morningReadingsEnabled ?? true,
                },
                {
                  name: 'lossPhotoThreshold',
                  label: 'Costo de pérdida que requiere foto (COP)',
                  type: 'money',
                  min: 0,
                  value: config.lossPhotoThreshold ?? 20000,
                  required: true,
                },
                ...state.flavors
                  .filter((f) => f.active)
                  .map((f) => ({
                    name: 'unexplained:' + f.id,
                    label: 'Aviso semanal de ' + f.name + ' si supera oz por bolsa (vacío: apagado)',
                    type: 'number' as const,
                    min: 0,
                    step: '.01',
                    value: config.unexplainedThresholds?.[f.id],
                  })),
              ].filter(
                (f) =>
                  section === 'all' ||
                  (section === 'forecast'
                    ? ['deliveryDays', 'safetyDays'].includes(f.name)
                    : section === 'morning'
                      ? f.name === 'morningReadingsEnabled'
                      : !['deliveryDays', 'safetyDays', 'morningReadingsEnabled'].includes(f.name)),
              ) as Field[]
            }
            onSubmit={async (values) => {
              const thresholds = Object.fromEntries(
                Object.entries(values)
                  .filter(([k, v]) => k.startsWith('unexplained:') && v !== null && v !== '')
                  .map(([k, v]) => [k.slice(12), Number(v)]),
              );
              const payload = Object.fromEntries(
                Object.entries(values).filter(([k]) => !k.startsWith('unexplained:')),
              );
              const result = await app.run('v4', {
                action: 'inventory_configure',
                ...payload,
                ...(section === 'tolerances' || section === 'all'
                  ? { unexplainedThresholds: thresholds }
                  : {}),
              });
              app.toast(result.message);
            }}
          />
        </Panel>
      )}
      {['all', 'forecast'].includes(section) && <PurchaseSettingsPanel />}
      {(section === 'all' || section === 'tanks') && <TankSettings />}
      {(section === 'all' || section === 'presentations') && (
        <Panel title="Presentaciones de dulces">
          <p>
            La receta usa el dulce. Cada apertura registra el contenido y costo de la presentación utilizada.
            Otro administrador aprueba los cambios.
          </p>
          {presentations(state).map((p) => (
            <div className="list-row" key={p.id}>
              <span>
                {p.name} · {p.contents} · {p.active ? 'Activa' : 'Inactiva'}
              </span>
              <button
                className="button secondary"
                onClick={() =>
                  setForm({
                    title: 'Editar presentación',
                    fields: [
                      { name: 'name', label: 'Nombre', value: p.name, required: true },
                      {
                        name: 'contents',
                        label: 'Contenido por paquete (unidad base del dulce)',
                        type: 'number',
                        min: 0.01,
                        step: '.01',
                        value: p.contents,
                        required: true,
                      },
                      {
                        name: 'cost',
                        label: 'Costo del paquete',
                        type: 'money',
                        min: 0,
                        value: p.cost,
                        required: true,
                      },
                      { name: 'active', label: 'Presentación activa', type: 'checkbox', value: p.active },
                    ],
                    submit: (v) =>
                      app.run('v4', { action: 'presentation', id: p.id, candyId: p.candyId, ...v }),
                  })
                }
              >
                Editar
              </button>
            </div>
          ))}
          <button
            className="button secondary"
            onClick={() =>
              setForm({
                title: 'Agregar presentación',
                fields: [
                  {
                    name: 'candyId',
                    label: 'Dulce',
                    type: 'select',
                    required: true,
                    options: candies(state).map((c) => ({
                      value: c.id,
                      label: c.name + ' (' + c.unit + ')',
                    })),
                  },
                  { name: 'name', label: 'Nombre de la presentación', required: true },
                  {
                    name: 'contents',
                    label: 'Contenido por paquete',
                    type: 'number',
                    min: 0.01,
                    step: '.01',
                    required: true,
                  },
                  { name: 'cost', label: 'Costo del paquete', type: 'money', min: 0, required: true },
                ],
                submit: (v) => app.run('v4', { action: 'presentation', ...v }),
              })
            }
          >
            Agregar presentación
          </button>
        </Panel>
      )}
      <Panel title="Catálogo de insumos">
        {(config.supplyCatalog ?? []).map((c) => (
          <div className="list-row" key={c.id}>
            <span>
              {c.name} · {c.contents} por paquete · {c.active ? 'Activo' : 'Por activar'}
              {duplicates.has(c.id) && ' · Repetido: ya existe un artículo con ese nombre'}
            </span>
            <button
              className="button secondary"
              onClick={() =>
                setForm({
                  title: 'Activar o editar insumo',
                  fields: [
                    { name: 'name', label: 'Nombre', value: c.name, required: true },
                    {
                      name: 'contents',
                      label: 'Unidades por paquete',
                      type: 'number',
                      min: 0.01,
                      value: c.contents,
                      required: true,
                    },
                    {
                      name: 'cost',
                      label: 'Costo del paquete',
                      type: 'money',
                      min: 0,
                      value: c.cost,
                      required: true,
                    },
                    { name: 'active', label: 'Insumo activo', type: 'checkbox', value: c.active },
                  ],
                  submit: (v) => app.run('v4', { action: 'supply_catalog', id: c.id, ...v }),
                })
              }
            >
              Editar
            </button>
          </div>
        ))}
      </Panel>
      {form && (
        <Modal title={form.title} onClose={() => setForm(undefined)}>
          <FieldsForm
            fields={
              form.title.includes('tanque')
                ? [
                    ...form.fields,
                    {
                      name: 'effectiveOn',
                      label: 'Vigente desde',
                      type: 'date',
                      required: true,
                      value: new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Bogota' }).format(
                        new Date(),
                      ),
                    },
                  ]
                : form.fields
            }
            onSubmit={async (v) => {
              const result = (await form.submit(v)) as { message: string };
              app.toast(result.message);
              setForm(undefined);
            }}
          />
        </Modal>
      )}
    </>
  );
}

export function RegisterArticle() {
  const app = useApp(),
    [open, setOpen] = useState(false);
  return (
    <>
      <button className="button secondary" onClick={() => setOpen(true)}>
        Registrar artículo nuevo
      </button>
      {open && (
        <Modal title="Artículo nuevo para compra" onClose={() => setOpen(false)}>
          <FieldsForm
            fields={[
              { name: 'name', label: 'Nombre del artículo', required: true },
              {
                name: 'category',
                label: 'Categoría',
                type: 'select',
                required: true,
                options: [
                  { value: 'Dulces', label: 'Dulces' },
                  { value: 'Insumos', label: 'Insumos' },
                ],
              },
              {
                name: 'unit',
                label: 'Unidad base del contenido',
                type: 'select',
                value: 'unidades',
                options: ['unidades', 'g', 'oz'].map((value) => ({ value, label: value })),
              },
              {
                name: 'contents',
                label: 'Contenido del paquete',
                type: 'number',
                min: 0.01,
                step: '.01',
                required: true,
              },
              { name: 'cost', label: 'Costo del paquete', type: 'money', min: 0, required: true },
            ]}
            onSubmit={async (values) => {
              const result = await app.run('v4', { action: 'register_article', ...values });
              app.toast(result.message);
              setOpen(false);
            }}
          />
        </Modal>
      )}
    </>
  );
}
