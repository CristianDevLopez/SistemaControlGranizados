import { useId, useState } from 'react';
import { orderSuppliers, type PurchaseSupplier } from '../domain/purchase-plan.ts';
import type { State } from '../domain/types.ts';
import { expenseCategories } from '../domain/v4-catalog.ts';
import { isPayrollCategory } from '../domain/payroll.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, type Field } from './components.tsx';

export function supplierFields(state: State, supplier?: Partial<PurchaseSupplier>): Field[] {
  return [
    { name: 'name', label: 'Nombre del proveedor', required: true, value: supplier?.name },
    {
      name: 'city',
      label: 'Ciudad',
      required: true,
      type: 'select',
      value: supplier?.city,
      options: ['Tarazá', 'Medellín'].map((value) => ({ value, label: value })),
    },
    {
      name: 'categories',
      label: 'Qué vende',
      type: 'multiselect',
      required: true,
      value: supplier?.categories ?? [],
      options: expenseCategories(state)
        .filter((item) => item.active !== false && !isPayrollCategory(item.name))
        .map(({ name, group }) => ({ value: name, label: `${group} · ${name}` })),
    },
    { name: 'phone', label: 'Teléfono (opcional)', value: supplier?.phone },
    { name: 'active', label: 'Activo', type: 'checkbox', value: supplier?.active !== false },
  ];
}

export function SupplierPicker({
  value,
  onChange,
  category,
  city,
}: {
  value: string;
  onChange: (value: string, created?: PurchaseSupplier) => void;
  category?: string;
  city?: PurchaseSupplier['city'];
}) {
  const app = useApp();
  const { state, actor } = app.data!;
  const listId = useId();
  const [create, setCreate] = useState(false);
  const suppliers = orderSuppliers(state)
    .filter((item) => item.active !== false)
    .toSorted(
      (a, b) =>
        Number(Boolean(b.categories?.includes(category ?? ''))) -
          Number(Boolean(a.categories?.includes(category ?? ''))) || a.name.localeCompare(b.name, 'es-CO'),
    );
  return (
    <div className="fields-form">
      <label className="field">
        Proveedor
        <input
          name="supplier"
          value={value}
          list={listId}
          autoComplete="off"
          onChange={(event) => onChange(event.target.value)}
          placeholder="Buscar proveedor…"
        />
        <datalist id={listId}>
          {suppliers.map((supplier) => (
            <option
              key={supplier.id}
              value={supplier.name}
              label={[supplier.city, ...(supplier.categories ?? [])].filter(Boolean).join(' · ')}
            />
          ))}
        </datalist>
      </label>
      {actor.role === 'admin' && (
        <button type="button" className="text-button" disabled={!app.online} onClick={() => setCreate(true)}>
          Crear proveedor
        </button>
      )}
      {create && (
        <Modal title="Crear proveedor" onClose={() => setCreate(false)}>
          <FieldsForm
            fields={supplierFields(state, {
              name: value,
              city,
              categories: category ? [category] : [],
            }).filter(({ name }) => name !== 'active')}
            onCancel={() => setCreate(false)}
            onSubmit={async (values) => {
              const newId = crypto.randomUUID();
              await app.run(
                'v4',
                { action: 'purchase_configure', section: 'supplier', newId, active: true, ...values },
                { onlineOnly: true },
              );
              onChange(values.name.trim(), {
                id: newId,
                name: values.name.trim(),
                city: values.city,
                categories: values.categories,
                phone: values.phone,
                active: true,
              });
              setCreate(false);
              app.toast('Proveedor guardado.');
            }}
          />
        </Modal>
      )}
    </div>
  );
}

export function selectedSupplier(state: State, name: string, created?: PurchaseSupplier) {
  const matches = (supplier: PurchaseSupplier) =>
    supplier.active !== false &&
    supplier.name.localeCompare(name.trim(), 'es-CO', { sensitivity: 'accent' }) === 0;
  return [created, ...orderSuppliers(state)].find((supplier) => supplier && matches(supplier));
}
