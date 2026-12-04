import { useRef, useState, type ComponentProps } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { articles } from '../domain/engine.ts';
import type { ShipmentLine, State } from '../domain/types.ts';
import { candies, expenseCategories } from '../domain/v4-catalog.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, MoneyInput, money, type Field } from './components.tsx';
import { RegisterArticle } from './V5InventorySettings.tsx';

export function purchaseCategoryField(state: State): Field {
  return {
    name: 'category',
    label: 'Categoría de compra',
    type: 'select',
    required: true,
    options: expenseCategories(state)
      .filter((category) => category.active !== false && category.group === 'Mercancía e insumos')
      .map((category) => ({ value: category.name, label: category.name })),
  };
}

type PurchaseRow = {
  id: number;
  article: string;
  quantity: number | '';
  unitCost: number | null;
};

const newRow = (id: number): PurchaseRow => ({ id, article: '', quantity: 1, unitCost: null });

export function PurchaseForm({
  paidAmount,
  onSubmit,
  ...form
}: Omit<ComponentProps<typeof FieldsForm>, 'onSubmit' | 'children'> & {
  paidAmount?: number;
  onSubmit: (values: Record<string, unknown>, items: ShipmentLine[]) => Promise<unknown>;
}) {
  const { state } = useApp().data!;
  const [rows, setRows] = useState(() => [newRow(0)]);
  const nextId = useRef(1);
  const isConversion = paidAmount !== undefined;
  const looseCandies = new Set(candies(state).map((candy) => candy.id));
  const available = articles(state).filter(
    ({ id }) =>
      !looseCandies.has(id) && (isConversion || (!id.startsWith('liquid:') && !id.startsWith('cup:'))),
  );
  const total = rows.reduce((sum, row) => sum + Number(row.quantity) * (row.unitCost ?? 0), 0);
  const update = (id: number, change: Partial<Omit<PurchaseRow, 'id'>>) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...change } : row)));
  return (
    <>
      <RegisterArticle />
      <FieldsForm
        {...form}
        onSubmit={async (values) => {
          const items = rows.map(({ article, quantity, unitCost }) => {
            if (!article || quantity === '' || unitCost === null)
              throw new Error('Completa el artículo, la cantidad y el costo unitario de cada fila.');
            return { article, quantity, unitCost };
          });
          await onSubmit(values, items);
        }}
      >
        <div className="lines-editor">
          {rows.map((row) => {
            const liquid = row.article.startsWith('liquid:');
            return (
              <div className="edit-line" key={row.id}>
                <label>
                  Artículo
                  <select
                    required
                    value={row.article}
                    onChange={(event) => update(row.id, { article: event.target.value })}
                  >
                    <option value="">Seleccionar…</option>
                    {available.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {row.article.startsWith('candy_pack:') ? 'Cantidad de paquetes cerrados' : 'Cantidad'}
                  <input
                    type="number"
                    min={liquid ? 0.000001 : 1}
                    step={liquid ? 'any' : 1}
                    required
                    value={row.quantity}
                    onChange={(event) => {
                      const value = event.target.value;
                      update(row.id, { quantity: value === '' ? '' : Number(value) });
                    }}
                  />
                </label>
                <label>
                  Costo unitario
                  <MoneyInput
                    required
                    preview={false}
                    onChange={(_, unitCost) => update(row.id, { unitCost })}
                  />
                </label>
                <button
                  className="icon-button"
                  type="button"
                  aria-label="Eliminar artículo"
                  disabled={rows.length === 1}
                  onClick={() => setRows((current) => current.filter(({ id }) => id !== row.id))}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="text-button"
            disabled={rows.length >= 100}
            onClick={() => {
              const row = newRow(nextId.current++);
              setRows((current) => [...current, row]);
            }}
          >
            <Plus size={15} />
            Agregar artículo
          </button>
        </div>
        {paidAmount !== undefined && (
          <p>
            Total de artículos {money(total)} · Monto pagado {money(paidAmount)}
          </p>
        )}
      </FieldsForm>
    </>
  );
}
