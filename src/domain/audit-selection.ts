import { physicalArticles } from './engine.ts';
import type { State } from './types.ts';
export function auditSelectionText(
  state: State,
  selection: { cash: boolean; items: string[]; global?: boolean },
) {
  const all = physicalArticles(state),
    names = selection.items.map((id) => {
      if (id === 'tank:all') return 'Niveles de los tanques · Todos los sabores';
      const flavor = state.flavors.find((item) => id === 'tank:' + item.id);
      if (flavor) return 'Niveles de tanques · ' + flavor.name;
      return all.find((a) => a.id === id)?.name ?? 'Artículo archivado';
    });
  return [
    ...(selection.cash ? ['Efectivo'] : []),
    ...names,
    ...(selection.global ? ['Niveles de los tanques', 'Bolsas abiertas con resto'] : []),
  ].join(', ');
}
