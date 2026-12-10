import { assert, id } from './engine.ts';
import type { V4Context } from './v4-runtime.ts';
import { operatingDay } from './operating-day.ts';
import { defaultLogistics, orderSuppliers, purchaseArticles } from './purchase-plan.ts';
import { expenseCategories } from './v4-catalog.ts';

function num(value: unknown, label: string, max: number, min = 0, integral = true) {
  assert(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= min &&
      value <= max &&
      (!integral || Number.isSafeInteger(value)),
    label + ' inválido.',
  );
  return value;
}
export function configurePurchases({ state, actor, command }: V4Context) {
  assert(
    actor.role === 'admin' && actor.online,
    'Solo un administrador conectado puede configurar el pedido.',
    'FORBIDDEN',
  );
  const p = command.payload;
  const config = (state.settings[0].purchase ??= {});
  if (p.section === 'rules') {
    const rules = { ...defaultLogistics };
    for (const key of Object.keys(rules) as (keyof typeof rules)[])
      rules[key] = num(
        p[key],
        'Valor de logística',
        key === 'bagsPerBox' ? 1000 : 1_000_000_000,
        key === 'bagsPerBox' ? 1 : 0,
      );
    config.logistics = rules;
    config.tankBottomOz = num(p.tankBottomOz, 'Fondo por tanque', 10000, 0, false);
    config.cupWastePercent = num(p.cupWastePercent, 'Merma de vasos', 100, 0, false);
  } else if (p.section === 'supplier') {
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    assert(
      name.length > 0 && name.length <= 80 && !/[\u0000-\u001f]/.test(name),
      'Escribe un nombre de proveedor de hasta 80 caracteres.',
    );
    const list = orderSuppliers(state).map((s) => ({ ...s }));
    assert(
      !list.some((s) => s.id !== p.id && s.name.toLocaleLowerCase('es') === name.toLocaleLowerCase('es')),
      'Ya existe ese proveedor.',
    );
    const update: Partial<(typeof list)[number]> = { name };
    if (p.city !== undefined) {
      assert(p.city === 'Tarazá' || p.city === 'Medellín', 'Selecciona la ciudad del proveedor.');
      update.city = p.city;
    }
    if (p.categories !== undefined) {
      const categories = new Set(expenseCategories(state).map((item) => item.name));
      assert(
        Array.isArray(p.categories) &&
          p.categories.length > 0 &&
          p.categories.length <= categories.size &&
          p.categories.every((item) => categories.has(item)),
        'Selecciona qué vende el proveedor.',
      );
      update.categories = [...new Set<string>(p.categories)];
    }
    if (p.phone !== undefined) {
      assert(
        typeof p.phone === 'string' && /^[+\d\s().-]{0,35}$/.test(p.phone),
        'Escribe un teléfono válido.',
      );
      update.phone = p.phone.trim();
    }
    if (p.active !== undefined) update.active = p.active === true;
    if (p.id) {
      const supplier = list.find((s) => s.id === p.id);
      assert(supplier, 'Proveedor desconocido.');
      Object.assign(supplier, update);
    } else {
      const supplierId = id(p.newId, 'Proveedor');
      assert(!list.some((s) => s.id === supplierId), 'Ya existe ese proveedor.');
      list.push({ ...update, id: supplierId, name });
    }
    config.suppliers = list;
  } else {
    assert(p.section === 'article', 'Selecciona una configuración de pedido.');
    const article = purchaseArticles(state).find((a) => a.id === p.articleId);
    assert(
      article && orderSuppliers(state).some((s) => s.id === p.supplierId),
      'Selecciona un artículo y su proveedor.',
    );
    (config.articles ??= {})[article.id] = {
      supplierId: String(p.supplierId),
      multiple: num(p.multiple, 'Múltiplo de compra', 10000, 1),
    };
  }
  return { message: 'Configuración de pedido guardada.' };
}
export function logSupplierDownload({ state, actor, command }: V4Context) {
  assert(actor.role === 'admin', 'El pedido corresponde al administrador.', 'FORBIDDEN');
  const articles = new Map(purchaseArticles(state).map((r) => [r.id, r]));
  const selected = command.payload.items;
  assert(
    Array.isArray(selected) && selected.length > 0 && selected.length <= articles.size,
    'Selecciona los artículos del pedido.',
  );
  const seen = new Set<string>(),
    groups = new Map<string, number>();
  for (const item of selected) {
    const row = articles.get(item?.id);
    assert(
      row && !seen.has(row.id) && !!row.supplierId && row.supplierId === item.supplierId,
      'Revisa el proveedor y los artículos.',
    );
    const quantity = num(item.quantity, 'Cantidad', Number.MAX_SAFE_INTEGER, 1);
    assert(quantity % row.multiple === 0, 'La cantidad debe respetar el múltiplo.');
    seen.add(row.id);
    groups.set(row.supplierId, (groups.get(row.supplierId) ?? 0) + 1);
  }
  const day = operatingDay(state.settings[0], command.at);
  const purchaseDownloads = Array.from(groups, ([id, count]) => {
    const supplier = orderSuppliers(state).find((s) => s.id === id);
    assert(supplier, 'Proveedor desconocido.');
    return { supplier: supplier.name, day, count };
  });
  return { message: purchaseDownloads.map(downloadLabel).join(' · '), purchaseDownloads };
}
export const downloadLabel = (r: { supplier: string; day: string; count: number }) =>
  'Pedido descargado: ' +
  r.supplier +
  ' · ' +
  r.day +
  ' · ' +
  r.count +
  (r.count === 1 ? ' artículo' : ' artículos');
