import type { State } from './types.ts';
import { candies } from './v4-catalog.ts';
import { supplies } from './supplies.ts';
import { assert } from './engine.ts';

/** Compara nombres sin mayúsculas, tildes, espacios de más ni plural ("Neveras" = "nevera"). */
export function articleNameKey(name: string) {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(' ')
      // Singular y plural dan la misma clave: nevera(s), bombón/bombones, chicle(s).
      .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word))
      .map((word) => (word.length > 3 ? word.replace(/([^aeiou])e$/, '$1') : word))
      .join(' ')
  );
}

const catalogIds = (state: State) => new Set((state.settings[0].v5?.supplyCatalog ?? []).map((c) => c.id));

/** Artículos que trae la app: sabores, vasos, neveras, coronitas, dulces e insumos de fábrica. */
function builtInNames(state: State) {
  const registered = catalogIds(state);
  return [
    { id: 'nevera', name: 'Neveras' },
    { id: 'coronita', name: 'Coronitas' },
    ...state.flavors.map((f) => ({ id: 'sealed_bag:' + f.id, name: f.name })),
    ...state.sizes.flatMap((s) =>
      [s.name, 'Vasos ' + s.name, 'Vasos de ' + s.name, 'Paquetes de vasos de ' + s.name].map((name) => ({
        id: 'package:' + s.id,
        name,
      })),
    ),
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
  const builtIn = new Map(builtInNames(state).map((item) => [articleNameKey(item.name), item.name]));
  return new Set(
    (state.settings[0].v5?.supplyCatalog ?? [])
      .filter((c) => builtIn.has(articleNameKey(c.name)))
      .map((c) => c.id),
  );
}

/** Nombre del artículo que ya usa ese nombre, si existe. */
export function existingArticleName(state: State, name: string, ownId?: string) {
  const key = articleNameKey(name);
  if (!key) return undefined;
  const others = [
    ...builtInNames(state),
    ...(state.settings[0].v5?.supplyCatalog ?? []).map((c) => ({ id: c.id, name: c.name })),
    ...candies(state).map((c) => ({ id: c.id, name: c.name })),
  ];
  return others.find((item) => item.id !== ownId && articleNameKey(item.name) === key)?.name;
}

export function assertNewArticleName(state: State, name: string, ownId?: string) {
  const existing = existingArticleName(state, name, ownId);
  assert(!existing, `Ya existe un artículo llamado ${existing}. Usa ese.`);
}
