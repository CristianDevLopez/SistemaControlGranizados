import { expect, it } from 'vitest';
import {
  articleNameKey,
  duplicateSupplyIds,
  existingArticleName,
  purchaseLabel,
} from '../src/domain/article-names.ts';
import { COOLER_SIZE_ID } from '../src/domain/initial.ts';
import { purchaseArticles } from '../src/domain/purchase-plan.ts';
import { purchaseChoices, purchaseGroup } from '../src/ui/purchase-choices.ts';
import { articles } from '../src/domain/engine.ts';
import { presentations } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, approveChange, cashier, fixture, ids, run } from './support/fixture.ts';

function withCooler() {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  s.sizes.find((size) => size.id === COOLER_SIZE_ID)!.active = true;
  return s;
}

const repeated = 'supply:2af796f1-87fa-4542-9d7c-62f3ad7553dc';

it('compara nombres sin mayúsculas, tildes, espacios de más ni plural', () => {
  expect(articleNameKey('  Neveras ')).toBe(articleNameKey('nevera'));
  expect(articleNameKey('Bombón')).toBe(articleNameKey('bombones'));
  expect(articleNameKey('Vasos  12 oz')).toBe(articleNameKey('vaso 12 OZ'));
  expect(articleNameKey('Pitillo cuchara')).not.toBe(articleNameKey('Pitillo'));
});

it('en el pedido las neveras van justo después de los vasos de 24 oz', () => {
  const ids = purchaseArticles(withCooler()).map((a) => a.id);
  const last24 = ids.indexOf('package:' + withCooler().sizes.find((s) => s.name === '24 oz')!.id);
  expect(last24).toBeGreaterThanOrEqual(0);
  expect(ids[last24 + 1]).toBe('nevera');
  expect(ids.indexOf('coronita')).toBeGreaterThan(ids.indexOf('nevera'));
});

it('un insumo registrado con el nombre de un artículo que ya existe no se ofrece para comprar', () => {
  const s = withCooler();
  // Así quedó en los datos reales: un insumo "Neveras" por activar junto al artículo Neveras.
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    supplyCatalog: [
      { id: repeated, name: 'Neveras', contents: 1, cost: 11000, active: true },
      { id: 'supply:servilletas', name: 'Servilletas', contents: 100, cost: 5000, active: true },
    ],
  };
  expect([...duplicateSupplyIds(s)]).toEqual([repeated]);
  const ids = purchaseArticles(s).map((a) => a.id);
  expect(ids).toContain('nevera');
  expect(ids).not.toContain(repeated);
  expect(ids).toContain('supply:servilletas');
});

it('no deja registrar un artículo nuevo con un nombre que ya existe', () => {
  const s = withCooler();
  const flavor = s.flavors[0].name.toUpperCase();
  for (const name of ['Neveras', ' nevera ', 'CORONITA', flavor, 'Vasos 12 oz', 'Pitillo cuchara', 'bombón'])
    expect(() =>
      run(
        s,
        'v4',
        { action: 'register_article', category: 'Insumos', name, contents: 1, cost: 11000 },
        admin,
      ),
    ).toThrow(/Ya existe un artículo llamado .+\. Usa ese\./);
  const created = run(
    s,
    'v4',
    { action: 'register_article', category: 'Insumos', name: 'Servilletas', contents: 100, cost: 5000 },
    cashier,
  );
  expect(() =>
    run(
      created.state,
      'v4',
      {
        action: 'register_article',
        category: 'Dulces',
        name: 'servilleta',
        unit: 'unidades',
        contents: 1,
        cost: 1,
      },
      admin,
    ),
  ).toThrow('Ya existe un artículo llamado Servilletas. Usa ese.');
});

it('al editar un insumo no deja ponerle el nombre de otro artículo, pero sí conservar el suyo', () => {
  const s = withCooler();
  const created = run(
    s,
    'v4',
    { action: 'register_article', category: 'Insumos', name: 'Servilletas', contents: 100, cost: 5000 },
    admin,
  );
  const id = created.result.referenceId as string;
  const edit = (name: string, state = created.state) =>
    run(state, 'v4', { action: 'supply_catalog', id, name, contents: 100, cost: 5000, active: true }, admin);
  expect(() => edit('Neveras')).toThrow('Ya existe un artículo llamado Neveras. Usa ese.');
  const kept = approveChange(edit('servilletas'));
  expect(kept.state.settings[0].v5?.supplyCatalog?.find((c) => c.id === id)).toMatchObject({
    name: 'servilletas',
    active: true,
  });
  expect(existingArticleName(kept.state, 'servilleta', id)).toBeUndefined();
});

it('en el formulario de compra las neveras salen en Vasos, debajo del de 24 oz, y el insumo repetido no', () => {
  const s = withCooler();
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    supplyCatalog: [{ id: repeated, name: 'Neveras', contents: 1, cost: 11000, active: false }],
  };
  const { available, groups } = purchaseChoices(s, {});
  const cups = groups.get('Paquetes de vasos')!.map((a) => a.id);
  const size24 = s.sizes.find((size) => size.name === '24 oz')!.id;
  expect(cups.at(-1)).toBe('nevera');
  expect(cups.at(-2)).toBe('package:' + size24);
  expect(purchaseGroup('nevera')).toBe('Paquetes de vasos');
  expect(groups.get('Otros artículos')!.some((a) => a.id === 'nevera')).toBe(false);
  expect(available.some((a) => a.id === repeated)).toBe(false);
  // Al corregir una compra que ya lo usa, se sigue mostrando como valor actual de la línea.
  const editing = purchaseChoices(s, { current: [repeated], line: repeated });
  expect(editing.groups.get('Insumos')!.map((a) => a.id)).toContain(repeated);
});

it('un insumo por activar con nombre propio sigue disponible para la compra que lo registró', () => {
  const s = withCooler();
  const created = run(
    s,
    'v4',
    { action: 'register_article', category: 'Insumos', name: 'Servilletas', contents: 100, cost: 5000 },
    admin,
  );
  const id = created.result.referenceId as string;
  expect(purchaseChoices(created.state, {}).available.some((a) => a.id === id)).toBe(true);
});

// Revisión de Cristian al PR #60.

it('caso 1: el nombre que muestra la compra («Neveras de 3 litros») también cuenta como ocupado', () => {
  const s = withCooler();
  expect(articleNameKey('Neveras de 3 litros')).toBe(articleNameKey('Nevera 3 litros'));
  expect(articleNameKey('Bolsa para la basura')).toBe(articleNameKey('Bolsas basura'));
  // Cada nombre que la compra muestra para un artículo de la app queda bloqueado para un insumo nuevo.
  const labels = articles(s)
    .map(({ id }) => purchaseLabel(s, id))
    .filter((label) => label !== undefined);
  expect(labels).toContain('Neveras de 3 litros');
  for (const name of [...labels, 'neveras de 3 LITROS', 'Nevera de 3 litros'])
    expect(() =>
      run(
        s,
        'v4',
        { action: 'register_article', category: 'Insumos', name, contents: 1, cost: 11000 },
        admin,
      ),
    ).toThrow(/Ya existe un artículo llamado .+\. Usa ese\./);
  // Un insumo que ya quedó con ese nombre se trata como repetido.
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    supplyCatalog: [{ id: repeated, name: 'Neveras de 3 litros', contents: 1, cost: 11000, active: true }],
  };
  expect([...duplicateSupplyIds(s)]).toEqual([repeated]);
});

it('caso 1: tampoco se puede crear ni renombrar un dulce o una presentación con el nombre de otro artículo', () => {
  const s = withCooler();
  const candy = (name: string, id?: string) =>
    run(s, 'v4', { action: 'candy', id, name, unit: 'unidades', perBag: 10, cost: 1000 }, admin);
  for (const name of ['Neveras de 3 litros', 'Coronitas', s.flavors[0].name])
    expect(() => candy(name)).toThrow(/Ya existe un artículo llamado .+\. Usa ese\./);
  // Conservar su propio nombre sigue funcionando.
  expect(() => candy('Bombones', 'supply:bombones')).not.toThrow();
  const presentation = (name: string) =>
    run(
      s,
      'v4',
      { action: 'presentation', candyId: 'supply:bombones', name, contents: 50, cost: 1000, active: true },
      admin,
    );
  expect(() => presentation('Neveras')).toThrow('Ya existe un artículo llamado Neveras. Usa ese.');
  expect(() => presentation('Bombones')).not.toThrow();
  expect(presentations(s).some((p) => p.candyId === 'supply:bombones')).toBe(true);
});

function purchaseWithRepeated() {
  // Así quedó la compra del 20-dic: 4 unidades en un insumo que se llama igual que el artículo Neveras.
  let s = withCooler();
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    supplyCatalog: [{ id: repeated, name: 'Servilletas', contents: 1, cost: 11000, active: false }],
  };
  s = run(
    s,
    'create_shipment',
    {
      from: 'Medellín',
      paidWith: 'treasury',
      locationId: ids.location,
      supplier: 'Surtiplásticos ficticio',
      items: [{ article: repeated, quantity: 4, unitCost: 11000 }],
    },
    admin,
  ).state;
  s.settings[0].v5!.supplyCatalog![0].name = 'Neveras';
  return s;
}

function correct(s: State, items: { article: string; quantity: number; unitCost: number }[]) {
  const expense = s.expenses.at(-1)!;
  return run(
    s,
    'v4',
    {
      action: 'correct_expense',
      operation: 'edit',
      expenseId: expense.id,
      version: expense.correctionVersion ?? 0,
      reason: 'Corrección de prueba con soporte',
      items,
    },
    admin,
  );
}

it('caso 3: en la corrección, el insumo repetido solo sale en la línea que lo tiene y mientras lo conserve', () => {
  const s = purchaseWithRepeated();
  const { forLine, groups } = purchaseChoices(s, { current: [repeated] });
  const has = (choices: ReturnType<typeof forLine>) => choices.available.some((a) => a.id === repeated);
  expect(has(forLine(repeated))).toBe(true);
  // La línea original pasó a la nevera correcta: ya no lo ofrece.
  expect(has(forLine('nevera'))).toBe(false);
  // Línea nueva, vacía.
  expect(has(forLine(''))).toBe(false);
  expect([...groups.values()].flat().some((a) => a.id === repeated)).toBe(false);
});

it('caso 3: una compra nueva no acepta el insumo repetido; la corrección solo lo conserva sin subirlo', () => {
  const s = purchaseWithRepeated();
  expect(() =>
    run(
      s,
      'create_shipment',
      {
        from: 'Medellín',
        paidWith: 'treasury',
        locationId: ids.location,
        supplier: 'Surtiplásticos ficticio',
        items: [{ article: repeated, quantity: 1, unitCost: 11000 }],
      },
      admin,
    ),
  ).toThrow('Ya existe un artículo llamado Neveras. Usa ese.');
  // Cambiar la línea a la nevera correcta funciona.
  expect(() => correct(s, [{ article: 'nevera', quantity: 4, unitCost: 11000 }])).not.toThrow();
  // Conservarlo igual o con menos unidades también.
  expect(() => correct(s, [{ article: repeated, quantity: 4, unitCost: 11000 }])).not.toThrow();
  expect(() =>
    correct(s, [
      { article: 'nevera', quantity: 3, unitCost: 11000 },
      { article: repeated, quantity: 1, unitCost: 11000 },
    ]),
  ).not.toThrow();
  // Subirle unidades no.
  expect(() =>
    correct(s, [
      { article: 'nevera', quantity: 1, unitCost: 11000 },
      { article: repeated, quantity: 5, unitCost: 11000 },
    ]),
  ).toThrow('Ya existe un artículo llamado Neveras. Usa ese.');
  // Y agregarlo a una compra que no lo tenía, tampoco.
  const plain = run(
    s,
    'create_shipment',
    {
      from: 'Medellín',
      paidWith: 'treasury',
      locationId: ids.location,
      supplier: 'Surtiplásticos ficticio',
      items: [{ article: 'nevera', quantity: 2, unitCost: 11000 }],
    },
    admin,
  ).state;
  expect(() =>
    correct(plain, [
      { article: 'nevera', quantity: 1, unitCost: 11000 },
      { article: repeated, quantity: 1, unitCost: 11000 },
    ]),
  ).toThrow('Ya existe un artículo llamado Neveras. Usa ese.');
});
