import { useState } from 'react';
import { expenseCategories as categories } from '../domain/v4-catalog.ts';
import { isPayrollCategory } from '../domain/payroll.ts';
import { hasPermission, isShiftCashier, shiftBlocksSales } from '../domain/access.ts';
import type { Shift } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal } from './components.tsx';
import { selectedSupplier, SupplierPicker } from './SupplierPicker.tsx';
import type { PurchaseSupplier } from '../domain/purchase-plan.ts';

export function RegisterCashExpense({ shift }: { shift?: Shift }) {
  const app = useApp();
  const { actor, state } = app.data!;
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState('');
  const [supplier, setSupplier] = useState('');
  const [createdSupplier, setCreatedSupplier] = useState<PurchaseSupplier>();
  const [description, setDescription] = useState('');
  const { auditId, expenseCategories, expenseLimit } = state.settings[0];
  const v4Categories = categories(state).filter(
    (c) => c.active !== false && c.group !== 'Mercancía e insumos' && !isPayrollCategory(c.name),
  );
  const selectedV4Category = v4Categories.find((c) => c.name === category);
  const modern = state.settings[0].v4Enabled;
  const chosen = selectedSupplier(state, supplier, createdSupplier);
  const looksLikeMerchandise =
    chosen?.categories?.some((name) =>
      categories(state).some((item) => item.name === name && item.group === 'Mercancía e insumos'),
    ) || /\b(bolsas?|granizados?|vasos?|paquetes?|dulces?|pitillos?)\b/i.test(description);
  if (
    app.viewRole ||
    shift?.status !== 'open' ||
    !isShiftCashier({ ...actor, online: app.online }, shift) ||
    !hasPermission(actor, 'expenses') ||
    (shiftBlocksSales(shift) && !state.settings[0].v4Enabled) ||
    auditId
  )
    return null;

  return (
    <>
      <button
        className="button secondary"
        disabled={!app.online}
        title={app.online ? undefined : 'Conéctate para registrar el gasto'}
        onClick={() => {
          setCategory('');
          setSupplier('');
          setDescription('');
          setOpen(true);
        }}
      >
        Registrar gasto
      </button>
      {open && (
        <Modal title="Registrar gasto" onClose={() => setOpen(false)}>
          <p>Registra el dinero que ya salió de caja. Un administrador revisará el gasto.</p>
          {modern && (
            <SupplierPicker
              value={supplier}
              category={category}
              city="Tarazá"
              onChange={(name, created) => {
                setSupplier(name);
                if (created) setCreatedSupplier(created);
              }}
            />
          )}
          {modern && looksLikeMerchandise && (
            <p className="notice warning" role="status">
              Parece mercancía para vender. Usa Compra en Tarazá si debe entrar al inventario.
            </p>
          )}
          <FieldsForm
            fields={[
              {
                name: 'category',
                label: 'Categoría',
                type: 'select',
                required: true,
                options: state.settings[0].v4Enabled
                  ? v4Categories
                      .filter((c) => !c.adminOnly)
                      .map((c) => ({ value: c.name, label: c.group + ' · ' + c.name }))
                  : expenseCategories
                      .filter((name) => !isPayrollCategory(name))
                      .map((value) => ({ value, label: value })),
              },
              {
                name: 'amount',
                label: 'Monto pagado',
                type: 'money',
                min: 1,
                max: expenseLimit,
                required: true,
              },
              ...(modern
                ? [
                    {
                      name: 'description',
                      label: 'Qué se compró',
                      type: 'textarea' as const,
                      required: selectedV4Category?.group === 'Otros',
                    },
                  ]
                : [{ name: 'supplier', label: 'Proveedor', required: true }]),
              ...(state.settings[0].v4Enabled && selectedV4Category
                ? [
                    {
                      name: 'shipmentIds',
                      label: 'Ligar a compras o envíos (opcional)',
                      type: 'multiselect' as const,
                      options: state.shipments.map((shipment) => ({
                        value: shipment.id,
                        label: `Compra · ${shipment.supplier} · ${new Intl.DateTimeFormat('es-CO', {
                          timeZone: 'America/Bogota',
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        }).format(new Date(shipment.at))} · ${shipment.from}`,
                      })),
                    },
                  ]
                : []),
              { name: 'evidenceId', label: 'Soporte fotográfico', type: 'photo' },
              { name: 'notes', label: 'Nota (obligatoria si no hay foto)', type: 'textarea' },
              ...(state.settings[0].v4Enabled && selectedV4Category?.group === 'Otros'
                ? [
                    {
                      name: 'nature',
                      label: 'Costo o gasto',
                      type: 'select' as const,
                      required: true,
                      options: ['Costo', 'Gasto'].map((value) => ({ value, label: value })),
                    },
                    {
                      name: 'behavior',
                      label: 'Fijo o variable',
                      type: 'select' as const,
                      required: true,
                      options: ['Fijo', 'Variable'].map((value) => ({ value, label: value })),
                    },
                  ]
                : []),
            ]}
            onValuesChange={(v) => {
              setCategory(v.category);
              setDescription(v.description ?? '');
            }}
            onCancel={() => setOpen(false)}
            onSubmit={async (values) => {
              if (modern && !chosen) throw new Error('Elige un proveedor del catálogo.');
              await app.run(
                'expense',
                {
                  ...values,
                  schemaVersion: 6,
                  source: 'cash',
                  shiftId: shift.id,
                  ...(modern && { formVersion: 2, supplierId: chosen!.id }),
                },
                { onlineOnly: true },
              );
              setOpen(false);
              app.toast('Gasto enviado a aprobación.');
            }}
          />
        </Modal>
      )}
    </>
  );
}
