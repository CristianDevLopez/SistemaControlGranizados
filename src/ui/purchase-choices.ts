import { articles } from '../domain/engine.ts';
import { duplicateSupplyIds } from '../domain/article-names.ts';
import type { State } from '../domain/types.ts';
import { candies } from '../domain/v4-catalog.ts';

export const purchaseGroups = [
  'Líquidos',
  'Paquetes de vasos',
  'Vasos sueltos',
  'Dulces',
  'Insumos',
  'Otros artículos',
];

export function purchaseGroup(id: string) {
  if (id.startsWith('sealed_bag:') || id.startsWith('liquid:')) return 'Líquidos';
  // Las neveras de 3 litros se compran con los vasos, después del de 24 oz.
  if (id.startsWith('package:') || id === 'nevera') return 'Paquetes de vasos';
  if (id.startsWith('cup:')) return 'Vasos sueltos';
  if (id.startsWith('candy_pack:')) return 'Dulces';
  return id.startsWith('supply:') ? 'Insumos' : 'Otros artículos';
}

/**
 * Artículos que se pueden elegir en una línea de compra, agrupados. `current` son los artículos que
 * ya tenía la compra que se corrige. Un insumo repetido (con el nombre de un artículo que ya existe)
 * solo aparece en la línea que lo tiene (`line`) y mientras conserve ese valor.
 */
export function purchaseChoices(
  state: State,
  {
    current = [],
    line,
    cashierPurchase = false,
    isConversion = false,
  }: {
    current?: string[];
    line?: string;
    cashierPurchase?: boolean;
    isConversion?: boolean;
  },
) {
  const looseCandies = new Set(candies(state).map((candy) => candy.id));
  const duplicates = duplicateSupplyIds(state);
  const all = articles(state);
  const choices = (line?: string) => {
    const available = all.filter(({ id }) =>
      duplicates.has(id)
        ? id === line
        : current.includes(id) ||
          (!looseCandies.has(id) &&
            (!cashierPurchase || /^(sealed_bag|package|candy_pack|supply):/.test(id)) &&
            (isConversion || (!id.startsWith('liquid:') && !id.startsWith('cup:')))),
    );
    const groups = new Map(purchaseGroups.map((label) => [label, [] as typeof available]));
    for (const article of available) groups.get(purchaseGroup(article.id))!.push(article);
    return { available, groups };
  };
  return { ...choices(line), forLine: choices };
}
