import { physicalArticles } from './engine.ts';
import type { ScheduledOpeningAudit, State } from './types.ts';
export function auditItemGroups(state: State) {
  const all = physicalArticles(state);
  return [
    { label: 'Bolsas selladas', items: all.filter((a) => a.id.startsWith('sealed_bag:')) },
    {
      label: 'Paquetes de vasos y vasos sueltos',
      items: all.filter((a) => a.id.startsWith('package:') || a.id.startsWith('cup:')),
    },
    { label: 'Neveras', items: all.filter((a) => a.id === 'nevera') },
    { label: 'Coronitas', items: all.filter((a) => a.id === 'coronita') },
    { label: 'Paquetes de dulces', items: all.filter((a) => a.id.startsWith('candy_pack:')) },
    { label: 'Insumos', items: all.filter((a) => a.id.startsWith('supply:')) },
  ].filter((g) => g.items.length);
}
export function openingAuditType(schedule: ScheduledOpeningAudit) {
  return schedule.global ? 'Global' : schedule.mode === 'full' ? 'Predeterminado' : 'Personalizado';
}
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
