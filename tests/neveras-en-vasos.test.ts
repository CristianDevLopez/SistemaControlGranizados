import { expect, it } from 'vitest';
import { articleNameKey, duplicateSupplyIds, existingArticleName } from '../src/domain/article-names.ts';
import { COOLER_SIZE_ID } from '../src/domain/initial.ts';
import { purchaseArticles } from '../src/domain/purchase-plan.ts';
import { purchaseChoices, purchaseGroup } from '../src/ui/purchase-choices.ts';
import { admin, approveChange, cashier, fixture, run } from './support/fixture.ts';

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
  const editing = purchaseChoices(s, { current: [repeated] });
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
