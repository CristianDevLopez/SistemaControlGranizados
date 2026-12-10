import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import {
  logisticsRules,
  orderSuppliers,
  purchaseArticles,
  type PurchaseSupplier,
} from '../domain/purchase-plan.ts';
import { FieldsForm, Modal, Panel, type Field } from './components.tsx';
import { supplierFields } from './SupplierPicker.tsx';

export function PurchaseSettingsPanel() {
  const app = useApp(),
    { state, actor } = app.data!;
  const [edit, setEdit] = useState<{ title: string; fields: Field[]; data: Record<string, unknown> }>();
  if (actor.role !== 'admin') return null;
  const rules = logisticsRules(state),
    suppliers = orderSuppliers(state),
    articles = purchaseArticles(state);
  async function save(data: Record<string, unknown>) {
    const result = await app.run('v4', { action: 'purchase_configure', ...data });
    app.toast(result.message);
    setEdit(undefined);
  }
  const supplier = (item?: PurchaseSupplier) =>
    setEdit({
      title: item ? 'Editar proveedor' : 'Crear proveedor',
      fields: supplierFields(state, item),
      data: { section: 'supplier', ...(item ? { id: item.id } : { newId: crypto.randomUUID() }) },
    });
  return (
    <>
      <Panel title="Consumo y logística del pedido">
        <FieldsForm
          fields={[
            {
              name: 'cupWastePercent',
              label: 'Merma de vasos (%)',
              type: 'number',
              min: 0,
              max: 100,
              step: '.01',
              value: state.settings[0].purchase?.cupWastePercent ?? 4,
              required: true,
            },
            {
              name: 'tankBottomOz',
              label: 'Fondo que queda en cada tanque (oz)',
              type: 'number',
              min: 0,
              step: '.01',
              value: state.settings[0].purchase?.tankBottomOz ?? 50,
              required: true,
            },
            {
              name: 'commissionPerBag',
              label: 'Comisión por bolsa de líquido',
              type: 'money',
              min: 0,
              value: rules.commissionPerBag,
              required: true,
            },
            {
              name: 'freightPerBox',
              label: 'Flete por caja',
              type: 'money',
              min: 0,
              value: rules.freightPerBox,
              required: true,
            },
            {
              name: 'bagsPerBox',
              label: 'Bolsas por caja',
              type: 'number',
              min: 1,
              value: rules.bagsPerBox,
              required: true,
            },
            {
              name: 'otherFreight',
              label: 'Flete estimado de los demás artículos',
              type: 'money',
              min: 0,
              value: rules.otherFreight,
              required: true,
            },
          ]}
          onSubmit={(v) => save({ section: 'rules', ...v })}
        />
      </Panel>
      <Panel
        title="Proveedores"
        action={
          <button className="button secondary" onClick={() => supplier()}>
            Crear proveedor
          </button>
        }
      >
        {suppliers.map((s) => (
          <div className="list-row" key={s.id}>
            <span>
              <strong>{s.name}</strong>
              <small>
                {[s.city, s.categories?.join(', '), s.phone, s.active === false ? 'Inactivo' : 'Activo']
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </span>
            <button
              className="text-button"
              aria-label={'Editar proveedor ' + s.name}
              onClick={() => supplier(s)}
            >
              Editar
            </button>
          </div>
        ))}
      </Panel>
      <Panel title="Artículos del pedido">
        {articles.map((a) => (
          <div className="list-row" key={a.id}>
            <span>
              <strong>{a.name}</strong>
              <small>
                {suppliers.find((s) => s.id === a.supplierId)?.name ?? 'Sin proveedor'} · múltiplo de{' '}
                {a.multiple} ({a.unit})
              </small>
            </span>
            <button
              className="text-button"
              aria-label={'Configurar ' + a.name}
              onClick={() =>
                setEdit({
                  title: a.name,
                  data: { section: 'article', articleId: a.id },
                  fields: [
                    {
                      name: 'supplierId',
                      label: 'Proveedor habitual',
                      type: 'select',
                      required: true,
                      value: a.supplierId,
                      options: suppliers.map((s) => ({ value: s.id, label: s.name })),
                    },
                    {
                      name: 'multiple',
                      label: 'Múltiplo de compra (' + a.unit + ')',
                      type: 'number',
                      min: 1,
                      max: 10000,
                      step: '1',
                      required: true,
                      value: a.multiple,
                    },
                  ],
                })
              }
            >
              Editar
            </button>
          </div>
        ))}
      </Panel>
      {edit && (
        <Modal title={edit.title} onClose={() => setEdit(undefined)}>
          <FieldsForm fields={edit.fields} onSubmit={(v) => save({ ...edit.data, ...v })} />
        </Modal>
      )}
    </>
  );
}
