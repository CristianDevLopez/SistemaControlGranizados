import { DomainError, type State } from './types.ts';
import { articles } from './engine.ts';
import { candies, candyRecipe, componentCost } from './v4-catalog.ts';
import { presentations, packageArticle, netBagOunces } from './v5-inventory.ts';
export interface ReportedLoss {
  kind: string;
  description: string;
  components: Record<string, number>;
  unitCosts: Record<string, number>;
  estimatedCost: number;
  costMissing: boolean;
  reason: string;
  from: string;
  until: string;
  notes: string;
  evidenceId?: string;
  photoRequired: boolean;
}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new DomainError(message);
}
function positive(value: unknown, integer = false) {
  check(
    typeof value === 'number' || (typeof value === 'string' && value.trim().length > 0),
    'Escribe una cantidad válida.',
  );
  const n = Number(value);
  check(
    Number.isFinite(n) && n > 0 && n <= 100000 && (!integer || Number.isInteger(n)),
    'Escribe una cantidad válida.',
  );
  return n;
}
export function lossPreview(state: State, input: Record<string, any>, at: string) {
  const components: Record<string, number> = {};
  let description = '';
  const add = (article: string, n: number) => {
    if (n) components[article] = (components[article] ?? 0) + n;
  };
  const qty = positive(
    input.quantity ?? 1,
    ['served', 'sealed_bag', 'cups'].includes(input.kind) ||
      (input.kind === 'candy' && input.candyMode !== 'loose'),
  );
  const flavor = state.flavors.find((f) => f.id === input.flavorId && f.active);
  const size = state.sizes.find((s) => s.id === input.sizeId && s.active);
  if (input.kind === 'served') {
    const ids = Array.isArray(input.flavorIds) ? [...new Set<string>(input.flavorIds)] : [];
    check(
      size &&
        ids.length >= 1 &&
        ids.length <= 2 &&
        ids.every((id) => state.flavors.some((f) => f.id === id && f.active)),
      'Selecciona tamaño y uno o dos sabores.',
    );
    add('cup:' + size.id, size.cups * qty);
    for (const id of ids) add('liquid:' + id, (size.ounces * qty) / ids.length);
    if (input.withCandy === true)
      for (const [id, n] of Object.entries(candyRecipe(state, size.id))) add(id, n * qty);
    description = `${qty} granizado(s) ${size.name} · ${ids.map((id) => state.flavors.find((f) => f.id === id)!.name).join(' / ')}${input.withCandy ? ' · con dulces' : ''}`;
  } else if (input.kind === 'open_bag') {
    const fraction = Number(input.fraction);
    check(flavor && [1 / 8, 0.25, 0.5, 7 / 8].includes(fraction), 'Selecciona sabor y fracción derramada.');
    add('liquid:' + flavor.id, netBagOunces(state) * fraction);
    description = `Bolsa abierta · ${flavor.name} · ${fraction * 100}%`;
  } else if (input.kind === 'sealed_bag') {
    check(flavor, 'Selecciona el sabor.');
    add('sealed_bag:' + flavor.id, qty);
    description = `${qty} bolsa(s) sellada(s) · ${flavor.name}`;
  } else if (input.kind === 'cups') {
    check(size, 'Selecciona el tamaño.');
    add('cup:' + size.id, qty);
    description = `${qty} vaso(s) vacío(s) · ${size.name}`;
  } else if (input.kind === 'candy') {
    const p = presentations(state).find((p) => p.id === input.presentationId);
    check(p, 'Selecciona la presentación.');
    if (input.candyMode === 'loose') {
      const candy = candies(state).find((c) => c.id === p.candyId);
      check(candy, 'Dulce desconocido.');
      positive(qty, candy.unit === 'unidades');
      add(p.candyId, qty);
    } else add(packageArticle(p.id), qty);
    description = `Dulces · ${p.name} · ${qty} ${input.candyMode === 'loose' ? 'sueltos' : 'paquetes cerrados'}`;
  } else {
    check(
      input.kind === 'other' && typeof input.what === 'string' && input.what.trim(),
      'Describe qué se perdió.',
    );
    check(
      articles(state).some((a) => a.id === input.article),
      'Selecciona el artículo.',
    );
    add(input.article, qty);
    description = input.what.trim();
  }
  check(Object.keys(components).length, 'La pérdida debe incluir algún componente.');
  const unitCosts: Record<string, number> = {};
  let costMissing = false,
    estimatedCost = 0;
  for (const [id, n] of Object.entries(components)) {
    const cost = componentCost(state, id, at);
    costMissing ||= cost === null;
    unitCosts[id] = cost ?? 0;
    estimatedCost += n * (cost ?? 0);
  }
  const largeComponents = Object.entries(components).some(
    ([id, n]) =>
      (id.startsWith('sealed_bag:') && n > 0) ||
      (id.startsWith('cup:') && n >= 3) ||
      (input.kind === 'other' && id.startsWith('liquid:') && n >= netBagOunces(state) / 4),
  );
  const photoRequired =
    largeComponents ||
    costMissing ||
    input.kind === 'sealed_bag' ||
    (input.kind === 'open_bag' && Number(input.fraction) >= 0.25) ||
    (['served', 'cups'].includes(input.kind) && qty >= 3) ||
    estimatedCost > (state.settings[0].v5?.lossPhotoThreshold ?? 20000);
  return { components, unitCosts, estimatedCost, costMissing, photoRequired, description };
}
export function prepareReportedLoss(state: State, input: Record<string, any>, at: string): ReportedLoss {
  const preview = lossPreview(state, input, at),
    from = Date.parse(input.from),
    until = Date.parse(input.until),
    reported = Date.parse(at);
  check(
    Number.isFinite(from) &&
      Number.isFinite(until) &&
      from <= until &&
      until <= reported &&
      from >= reported - 86400000,
    'Indica un rango dentro de las últimas 24 horas.',
  );
  check(
    ['Derrame', 'Mal almacenamiento', 'Otro'].includes(input.reasonType),
    'Selecciona el tipo de pérdida.',
  );
  check(
    input.reasonType !== 'Otro' || (typeof input.reasonOther === 'string' && input.reasonOther.trim()),
    'Describe el tipo de pérdida.',
  );
  check(
    String(input.notes ?? '').length <= 1500 &&
      String(input.reasonOther ?? '').length <= 500 &&
      String(input.what ?? '').length <= 500,
    'La descripción o nota es demasiado larga.',
  );
  const notes = String(input.notes ?? '').trim(),
    evidenceId = input.evidenceId ? String(input.evidenceId) : undefined;
  check(!preview.photoRequired || evidenceId, 'Esta pérdida requiere fotografía.');
  check(evidenceId || notes, 'Escribe una nota si no adjuntas foto.');
  return {
    ...preview,
    kind: input.kind,
    reason: input.reasonType === 'Otro' ? input.reasonOther.trim() : input.reasonType,
    from: new Date(from).toISOString(),
    until: new Date(until).toISOString(),
    notes,
    evidenceId,
  };
}
