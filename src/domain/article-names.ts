import type { State } from './types.ts';
import { candies } from './v4-catalog.ts';
import { supplies } from './supplies.ts';
import { assert } from './engine.ts';

/** Palabras de enlace que no cambian el artículo: "Neveras de 3 litros" = "Nevera 3 litros". */
const connectors = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'para', 'con', 'x', 'y']);

/** Compara nombres sin mayúsculas, tildes, espacios de más, palabras de enlace ni plural ("Neveras" = "nevera"). */
export function articleNameKey(name: string) {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(' ')
      .filter((word) => !connectors.has(word))
      // Singular y plural dan la misma clave: nevera(s), bombón/bombones, chicle(s).
      .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word))
      .map((word) => (word.length > 3 ? word.replace(/([^aeiou])e$/, '$1') : word))
      .join(' ')
  );
}

/**
 * Nombre con que el formulario de compra muestra un artículo de la app. Es la única fuente: el
 * formulario lo usa para la opción y la validación de nombres lo trata como un nombre ya ocupado.
 */
export function purchaseLabel(state: State, id: string): string | undefined {
  if (id === 'nevera') return 'Neveras de 3 litros';
  const size = state.sizes.find((item) => item.id === id.split(':')[1]);
  if (size && id.startsWith('package:')) return 'Paquetes de vasos de ' + size.name;
  if (size && id.startsWith('cup:')) return 'Vasos sueltos de ' + size.name;
  return undefined;
}

const catalogIds = (state: State) => new Set((state.settings[0].v5?.supplyCatalog ?? []).map((c) => c.id));

/** Artículos que trae la app: sabores, vasos, neveras, coronitas, dulces e insumos de fábrica. */
function builtInNames(state: State) {
  const registered = catalogIds(state);
  const labelled = (id: string, names: string[]) =>
    [...names, purchaseLabel(state, id)].filter((name) => name !== undefined).map((name) => ({ id, name }));
  return [
    ...labelled('nevera', ['Neveras']),
    { id: 'coronita', name: 'Coronitas' },
    ...state.flavors.map((f) => ({ id: 'sealed_bag:' + f.id, name: f.name })),
    ...state.sizes.flatMap((s) => [
      ...labelled('package:' + s.id, [s.name, 'Vasos ' + s.name, 'Vasos de ' + s.name]),
      ...labelled('cup:' + s.id, []),
    ]),
    ...supplies(state)
      .filter((s) => !registered.has(s.id))
      .map((s) => ({ id: s.id, name: s.name })),
    ...candies(state)
      .filter((c) => !registered.has(c.id))
      .map((c) => ({ id: c.id, name: c.name })),
    ...(state.settings[0].v5?.presentations ?? []).map((p) => ({ id: p.id, name: p.name })),
  ];
}

/**
 * Insumos registrados a mano con el nombre de un artículo que ya existe (por ejemplo, un insumo
 * "Neveras" junto al artículo Neveras). Se conservan para el historial, pero no se ofrecen para elegir.
 */
export function duplicateSupplyIds(state: State) {
  const builtIn = new Set(builtInNames(state).map((item) => articleNameKey(item.name)));
  return new Set(
    (state.settings[0].v5?.supplyCatalog ?? [])
      .filter((c) => builtIn.has(articleNameKey(c.name)))
      .map((c) => c.id),
  );
}

/** Nombre del artículo que ya usa ese nombre, si existe. `ownIds` son los registros del mismo artículo. */
export function existingArticleName(state: State, name: string, ownIds: string | string[] = []) {
  const key = articleNameKey(name);
  if (!key) return undefined;
  const own = new Set([ownIds].flat());
  const others = [
    ...builtInNames(state),
    ...(state.settings[0].v5?.supplyCatalog ?? []).map((c) => ({ id: c.id, name: c.name })),
    ...candies(state).map((c) => ({ id: c.id, name: c.name })),
  ];
  return others.find((item) => !own.has(item.id) && articleNameKey(item.name) === key)?.name;
}

export function assertNewArticleName(state: State, name: string, ownIds?: string | string[]) {
  const existing = existingArticleName(state, name, ownIds);
  assert(!existing, `Ya existe un artículo llamado ${existing}. Usa ese.`);
}

/** Al crear o renombrar: solo se valida si el nombre cambia, para no bloquear registros antiguos. */
export function assertRenamedArticleName(
  state: State,
  name: string,
  previous: string | undefined,
  ownIds?: string | string[],
) {
  if (previous === undefined || articleNameKey(previous) !== articleNameKey(name))
    assertNewArticleName(state, name, ownIds);
}

/** Un insumo repetido no se usa en compras nuevas: se pide el artículo que ya existe. */
export function assertNotDuplicateSupply(
  state: State,
  article: string,
  duplicates = duplicateSupplyIds(state),
) {
  if (!duplicates.has(article)) return;
  const supply = state.settings[0].v5?.supplyCatalog?.find((c) => c.id === article);
  assert(
    false,
    `Ya existe un artículo llamado ${existingArticleName(state, supply!.name, article)}. Usa ese.`,
  );
}
