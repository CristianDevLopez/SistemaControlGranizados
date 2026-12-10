import { useRef, useState, type ComponentProps } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { articles } from '../domain/engine.ts';
import type { ShipmentLine, State } from '../domain/types.ts';
import { candies, expenseCategories } from '../domain/v4-catalog.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, MoneyInput, money, type Field } from './components.tsx';
import { RegisterArticle } from './V5InventorySettings.tsx';

export function purchaseCategoryField(state: State, cashierPurchase = false): Field {
  return {
    name: 'category',
    label: 'Categoría de compra',
    type: 'select',
    required: true,
    options: expenseCategories(state)
      .filter(
        (category) =>
          category.active !== false &&
          category.group === 'Mercancía e insumos' &&
          (!cashierPurchase || category.name !== 'Coronitas'),
      )
      .map((category) => ({ value: category.name, label: category.name })),
  };
}

type PurchaseRow = {
  id: number;
  article: string;
  quantity: number | '';
  unitCost: number | null;
  fixedAmount?: number;
  group?: string;
};

const newRow = (id: number): PurchaseRow => ({ id, article: '', quantity: 1, unitCost: null });
const purchaseGroups = [
  'Líquidos',
  'Paquetes de vasos',
  'Vasos sueltos',
  'Dulces',
  'Insumos',
  'Otros artículos',
];
const formPurchaseGroups = [
  { value: 'Paquetes de vasos', label: 'Vasos' },
  { value: 'Líquidos', label: 'Bolsas selladas' },
  { value: 'Dulces', label: 'Dulces' },
  { value: 'Insumos', label: 'Insumos' },
  { value: 'Otros artículos', label: 'Otros artículos' },
];
const suggestedPurchaseGroups: Record<string, string> = {
  'Vasos y desechables': 'Paquetes de vasos',
  Líquido: 'Líquidos',
  Dulces: 'Dulces',
  Pitillos: 'Insumos',
  Empaques: 'Insumos',
  Coronitas: 'Otros artículos',
};

function purchaseGroup(id: string) {
  if (id.startsWith('sealed_bag:') || id.startsWith('liquid:')) return 'Líquidos';
  if (id.startsWith('package:')) return 'Paquetes de vasos';
  if (id.startsWith('cup:')) return 'Vasos sueltos';
  if (id.startsWith('candy_pack:')) return 'Dulces';
  return id.startsWith('supply:') ? 'Insumos' : 'Otros artículos';
}

function purchaseArticleName(state: State, id: string, fallback: string) {
  const size = state.sizes.find((item) => item.id === id.split(':')[1]);
  if (size && id.startsWith('package:')) return 'Paquetes de vasos de ' + size.name;
  if (size && id.startsWith('cup:')) return 'Vasos sueltos de ' + size.name;
  return fallback;
}

export function purchaseInventoryText(state: State, lines: Pick<ShipmentLine, 'article' | 'quantity'>[]) {
  const names = new Map(articles(state).map((item) => [item.id, item.name]));
  return lines
    .map(({ article, quantity }) => {
      const size = state.sizes.find((item) => item.id === article.split(':')[1]);
      if (size && article.startsWith('package:'))
        return quantity + (quantity === 1 ? ' paquete' : ' paquetes') + ' de vasos de ' + size.name;
      if (size && article.startsWith('cup:'))
        return quantity + (quantity === 1 ? ' vaso suelto' : ' vasos sueltos') + ' de ' + size.name;
      const flavor = state.flavors.find((item) => article === 'sealed_bag:' + item.id);
      if (flavor) return quantity + (quantity === 1 ? ' bolsa de ' : ' bolsas de ') + flavor.name;
      return quantity + ' × ' + (names.get(article) ?? 'Artículo archivado');
    })
    .join(', ');
}

export function PurchaseForm({
  paidAmount,
  initialItems,
  inventorySummary = false,
  fixedLineAmounts = false,
  categorized = false,
  cashierPurchase = false,
  purchaseCategory,
  onSubmit,
  ...form
}: Omit<ComponentProps<typeof FieldsForm>, 'onSubmit' | 'children'> & {
  paidAmount?: number;
  initialItems?: ShipmentLine[];
  inventorySummary?: boolean;
  fixedLineAmounts?: boolean;
  categorized?: boolean;
  cashierPurchase?: boolean;
  purchaseCategory?: string;
  onSubmit: (values: Record<string, unknown>, items: ShipmentLine[]) => Promise<unknown>;
}) {
  const { state } = useApp().data!;
  const [rows, setRows] = useState<PurchaseRow[]>(() =>
    initialItems?.length ? initialItems.map((line, id) => ({ id, ...line })) : [newRow(0)],
  );
  const nextId = useRef(rows.length);
  const isConversion = paidAmount !== undefined;
  const looseCandies = new Set(candies(state).map((candy) => candy.id));
  const available = articles(state).filter(
    ({ id }) =>
      initialItems?.some((item) => item.article === id) ||
      (!looseCandies.has(id) &&
        (!cashierPurchase || /^(sealed_bag|package|candy_pack|supply):/.test(id)) &&
        (isConversion || (!id.startsWith('liquid:') && !id.startsWith('cup:')))),
  );
  const groups = new Map(purchaseGroups.map((label) => [label, [] as typeof available]));
  for (const article of available) groups.get(purchaseGroup(article.id))!.push(article);
  const suggestedGroup = suggestedPurchaseGroups[purchaseCategory ?? ''];
  const preferredGroup = groups.get(suggestedGroup)?.length ? suggestedGroup : '';
  const total = rows.reduce((sum, row) => sum + Number(row.quantity) * (row.unitCost ?? 0), 0);
  const update = (id: number, change: Partial<Omit<PurchaseRow, 'id'>>) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...change } : row)));
  return (
    <>
      {!cashierPurchase && <RegisterArticle />}
      <FieldsForm
        {...form}
        onSubmit={async (values) => {
          const items = rows.map(({ article, quantity, unitCost, fixedAmount }) => {
            if (!article || quantity === '' || unitCost === null)
              throw new Error('Completa el artículo, la cantidad y el costo unitario de cada fila.');
            return { article, quantity, unitCost, ...(fixedAmount !== undefined && { fixedAmount }) };
          });
          await onSubmit(values, items);
        }}
      >
        <div className="lines-editor">
          {rows.map((row) => {
            const liquid = row.article.startsWith('liquid:');
            const group = row.group ?? preferredGroup;
            return (
              <div className="edit-line" key={row.id}>
                {categorized && (
                  <label>
                    Tipo de artículo
                    <select
                      value={group}
                      onChange={(event) =>
                        update(row.id, {
                          group: event.target.value,
                          article:
                            row.article && purchaseGroup(row.article) === event.target.value
                              ? row.article
                              : '',
                        })
                      }
                    >
                      <option value="">Todos los artículos</option>
                      {formPurchaseGroups
                        .filter(({ value }) => groups.get(value)?.length)
                        .map(({ value, label }) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                    </select>
                  </label>
                )}
                <label>
                  Artículo
                  <select
                    required
                    value={row.article}
                    onChange={(event) => {
                      const article = event.target.value;
                      update(row.id, {
                        article,
                        ...(categorized && article && { group: purchaseGroup(article) }),
                      });
                    }}
                  >
                    <option value="">Seleccionar…</option>
                    {row.article && !available.some(({ id }) => id === row.article) && (
                      <option value={row.article}>Artículo archivado</option>
                    )}
                    {[...groups]
                      .filter(([label, items]) => items.length && (!group || label === group))
                      .map(([label, items]) => (
                        <optgroup key={label} label={label}>
                          {items.map(({ id, name }) => (
                            <option key={id} value={id}>
                              {purchaseArticleName(state, id, name)}
                            </option>
                          ))}
                        </optgroup>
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
                    amount={row.unitCost === null ? null : Math.round(row.unitCost)}
                    onChange={(_, unitCost) => update(row.id, { unitCost })}
                  />
                </label>
                {fixedLineAmounts && (
                  <label>
                    Importe fijado de la línea
                    <MoneyInput
                      amount={row.fixedAmount ?? null}
                      onChange={(_, fixedAmount) => update(row.id, { fixedAmount: fixedAmount ?? undefined })}
                    />
                  </label>
                )}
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
              setRows((current) => [...current, { ...row, group: current.at(-1)?.group ?? preferredGroup }]);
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
        {inventorySummary && rows.some((row) => row.article && Number(row.quantity) > 0) && (
          <p className="notice">
            <strong>Entran al inventario</strong>
            {' · '}
            {purchaseInventoryText(
              state,
              rows.flatMap(({ article, quantity }) => (article && quantity ? [{ article, quantity }] : [])),
            )}
          </p>
        )}
      </FieldsForm>
    </>
  );
}
