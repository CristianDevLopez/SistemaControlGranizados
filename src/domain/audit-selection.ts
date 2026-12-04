import { physicalArticles } from './engine.ts';
import type { State } from './types.ts';
export function auditSelectionText(
  state: State,
  selection: { cash: boolean; items: string[]; global?: boolean },
) {
  const all = physicalArticles(state),
    names = selection.items.map((id) => all.find((a) => a.id === id)?.name ?? 'Artículo archivado');
  return [
    ...(selection.cash ? ['Efectivo'] : []),
    ...names,
    ...(selection.global ? ['Niveles de los tanques', 'Bolsas abiertas con resto'] : []),
  ].join(', ');
}
