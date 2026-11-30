import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { candies } from '../domain/v4-catalog.ts';
import { machines, presentations, isGlobalCountApproved } from '../domain/v5-inventory.ts';
import { FieldsForm, Modal, Panel, type Field } from './components.tsx';
export function V5InventorySettings() {
  const app = useApp(),
    { state } = app.data!,
    config = state.settings[0].v5 ?? {};
  const [form, setForm] = useState<{
    title: string;
    fields: Field[];
    submit: (v: Record<string, any>) => Promise<unknown>;
  }>();
  const machineList = machines(state);
  return (
    <>
      <Panel title="Referencia de inventario">
        {(config.scheduledCatalog ?? []).map((item) => (
          <p key={item.id}>
            Cambio de {item.payload.action === 'recipe' ? 'receta' : 'dulce'} aprobado · vigente desde{' '}
            {new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium' }).format(
              new Date(item.effectiveAt),
            )}
          </p>
        ))}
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
          ]}
          submit="Elegir referencia"
          onSubmit={async (values) => {
            const result = await app.run('v4', { action: 'inventory_reference', ...values });
            app.toast(result.message);
          }}
        />
      </Panel>
      <Panel title="Máquinas y abastecimiento">
        <FieldsForm
          fields={[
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
              name: 'candyAlertsEnabled',
              label: 'Activar alertas de dulces después de revisar el histórico',
              type: 'checkbox',
              value: config.candyAlertsEnabled ?? false,
            },
          ]}
          onSubmit={async (values) => {
            const result = await app.run('v4', { action: 'inventory_configure', ...values });
            app.toast(result.message);
          }}
        />
        {machineList.map((m) => (
          <div className="list-row" key={m.id}>
            <span>
              {m.name} · {m.liters} L
            </span>
            <button
              className="button secondary"
              onClick={() =>
                setForm({
                  title: 'Configurar tanque',
                  fields: [
                    { name: 'name', label: 'Nombre del tanque', value: m.name, required: true },
                    {
                      name: 'flavorId',
                      label: 'Sabor',
                      type: 'select',
                      value: m.flavorId,
                      required: true,
                      options: state.flavors
                        .filter((f) => f.active)
                        .map((f) => ({ value: f.id, label: f.name })),
                    },
                    {
                      name: 'liters',
                      label: 'Capacidad en litros',
                      type: 'number',
                      min: 0.1,
                      step: '.1',
                      value: m.liters,
                      required: true,
                    },
                  ],
                  submit: (v) =>
                    app.run('v4', {
                      action: 'inventory_configure',
                      machines: machineList.map((old) => (old.id === m.id ? { ...old, ...v } : old)),
                    }),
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
              title: 'Agregar tanque',
              fields: [
                { name: 'name', label: 'Nombre', required: true },
                {
                  name: 'flavorId',
                  label: 'Sabor',
                  type: 'select',
                  required: true,
                  options: state.flavors.filter((f) => f.active).map((f) => ({ value: f.id, label: f.name })),
                },
                {
                  name: 'liters',
                  label: 'Capacidad en litros',
                  type: 'number',
                  min: 0.1,
                  step: '.1',
                  value: 12,
                  required: true,
                },
              ],
              submit: (v) =>
                app.run('v4', {
                  action: 'inventory_configure',
                  machines: [...machineList, { id: crypto.randomUUID(), ...v }],
                }),
            })
          }
        >
          Agregar tanque
        </button>
      </Panel>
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
                  options: candies(state).map((c) => ({ value: c.id, label: c.name + ' (' + c.unit + ')' })),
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
      <Panel title="Catálogo de insumos">
        {(config.supplyCatalog ?? []).map((c) => (
          <div className="list-row" key={c.id}>
            <span>
              {c.name} · {c.contents} por paquete · {c.active ? 'Activo' : 'Por activar'}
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
            fields={form.fields}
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
