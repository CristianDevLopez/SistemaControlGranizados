import { DomainError, type State } from './types.ts';
import { articles } from './engine.ts';
import { candies, candyRecipe, componentCost } from './v4-catalog.ts';
import { presentations, packageArticle, netBagOunces } from './v5-inventory.ts';
import { addDays, businessDay } from './business-date.ts';
import { COOLER_SIZE_ID } from './initial.ts';

const lossReasonLabels = {
  damaged: 'Llegó dañado',
  defect: 'Defecto de fábrica',
  storage: 'Mal almacenamiento',
  accident: 'Accidente al manipular o servir',
  machine: 'Falla de máquina',
  other: 'Otro',
} as const;
type LossReason = (typeof lossReasonLabels)[keyof typeof lossReasonLabels];

const lossExamples = {
  served: [
    'Envase o ingrediente dañado al recibirlo',
    'Vaso que gotea por un defecto',
    'Producto al que le faltó frío',
    'Se volcó al servir',
    'La máquina dejó de enfriar',
  ],
  open_bag: [
    'La bolsa llegó perforada',
    'El sello falló al abrirla',
    'Se conservó a una temperatura incorrecta',
    'Se regó al llenar el tanque',
    'El tanque goteó o falló el control de frío',
  ],
  sealed_bag: [
    'La bolsa llegó rota',
    'El empaque venía mal sellado',
    'Se guardó expuesta al calor',
    'Se perforó al moverla',
  ],
  cups: [
    'Llegaron aplastados',
    'Venían agrietados o deformes',
    'Se humedecieron al guardarlos',
    'Se rompieron al separarlos',
  ],
  candy: [
    'El paquete llegó roto',
    'El sello del paquete venía abierto',
    'Se dañaron por calor o humedad',
    'Se cayeron al abrir el paquete',
  ],
  other: [
    'Llegó golpeado',
    'Venía con un defecto de fabricación',
    'Se dañó donde se guardaba',
    'Cayó al manipularlo',
  ],
} as const;

export function lossReasons(kind: unknown, article?: unknown) {
  const examples =
    kind === 'served' || kind === 'open_bag' || kind === 'sealed_bag' || kind === 'cups' || kind === 'candy'
      ? lossExamples[kind]
      : lossExamples.other;
  const labels = Object.values(lossReasonLabels);
  const options = examples.map((example, index) => ({
    value: labels[index],
    label: `${labels[index]} · ${example}`,
  }));
  if (kind === 'other' && typeof article === 'string' && article.startsWith('liquid:'))
    options.push({ value: lossReasonLabels.machine, label: 'Falla de máquina · El tanque perdió líquido' });
  return [...options, { value: lossReasonLabels.other, label: lossReasonLabels.other }];
}

export interface ReportedLoss {
  kind: string;
  description: string;
  components: Record<string, number>;
  unitCosts: Record<string, number>;
  estimatedCost: number;
  saleValue?: number;
  saleArticle?: string;
  saleBasis?: string;
  costMissing: boolean;
  reason: string;
  reasonType?: LossReason;
  occurredAt?: string;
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
/** Texto fijo que reemplaza «¿Qué?» al consultar el costo: el costo no depende de lo escrito. */
export const LOSS_QUOTE_WHAT = 'descripción';
/**
 * Lo que necesita la consulta de costo de una pérdida. Lo escrito en «¿Qué?» solo importa para saber
 * si está vacío, así que escribir la descripción no repite la consulta con cada letra.
 */
export function lossQuoteInput(values: Record<string, any>, kind: string, candyMode: string) {
  const input: Record<string, unknown> = Object.fromEntries(
    [
      'sizeId',
      'flavorIds',
      'flavorId',
      'fraction',
      'quantity',
      'withCandy',
      'keptCup',
      'presentationId',
      'article',
    ].map((key) => [key, values[key]]),
  );
  input.what = typeof values.what === 'string' && values.what.trim() ? LOSS_QUOTE_WHAT : values.what;
  return { ...input, kind, candyMode };
}
/**
 * Falso solo si a la pérdida le falta algo que lossPreview exige; entonces la consulta fallaría y no
 * se envía. Verdadero no garantiza que el cálculo funcione: eso lo decide el servidor.
 */
export function lossQuoteReady(input: Record<string, any>) {
  const quantity = input.quantity;
  if (
    quantity !== undefined &&
    !(
      (typeof quantity === 'number' || (typeof quantity === 'string' && quantity.trim().length > 0)) &&
      Number(quantity) > 0 &&
      Number(quantity) <= 100000
    )
  )
    return false;
  switch (input.kind) {
    case 'served':
      return !!input.sizeId && Array.isArray(input.flavorIds) && input.flavorIds.length > 0;
    case 'open_bag':
      return !!input.flavorId && [1 / 8, 0.25, 0.5, 7 / 8].includes(Number(input.fraction));
    case 'sealed_bag':
      return !!input.flavorId;
    case 'cups':
      return !!input.sizeId;
    case 'candy':
      return !!input.presentationId;
    case 'other':
      return typeof input.what === 'string' && !!input.what.trim() && !!input.article;
    default:
      return false;
  }
}
/**
 * MR-20: la merma lleva siempre las dos medidas. El líquido suelto que se pierde vale, en venta, los
 * vasos de 16 oz que habría dado, al precio de su tipo (con o sin licor). Devuelve el valor por onza,
 * o nada si no hay un tamaño con precio de ese tipo.
 */
export function looseLiquidSale(state: State, flavorId: string) {
  const liquor = !!state.flavors.find((f) => f.id === flavorId)?.alcohol;
  const reference = state.sizes
    .filter((s) => s.active && s.id !== COOLER_SIZE_ID && s.cups > 0 && s.ounces > 0)
    .sort((a, b) => Math.abs(a.ounces - 16) - Math.abs(b.ounces - 16))[0];
  const price = reference && ((liquor ? reference.alcoholPrice : reference.plainPrice) ?? 0);
  if (!price) return undefined;
  return {
    saleValue: price / reference.cups / reference.ounces,
    saleBasis: `Vasos de ${reference.name} ${liquor ? 'con licor' : 'sin licor'} que habría dado`,
    /** Tamaño de referencia: las onzas entre `cupOunces` son los vasos que habría dado el líquido. */
    cupName: reference.name,
    cupOunces: reference.ounces,
  };
}
export function lossPreview(state: State, input: Record<string, any>, at: string) {
  const components: Record<string, number> = {};
  let description = '';
  let saleValue = 0,
    saleArticle: string | undefined,
    saleBasis: string | undefined;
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
  const liquidSale = (flavorId: string) => {
    const sale = looseLiquidSale(state, flavorId);
    if (!sale) return;
    saleArticle = 'liquid:' + flavorId;
    ({ saleValue, saleBasis } = sale);
  };
  // MR-21: la bolsa sellada vale, en venta, los vasos que da su líquido. Es la misma cuenta del líquido
  // suelto, con las onzas de la bolsa entera.
  const bagSale = (flavorId: string) => {
    const sale = looseLiquidSale(state, flavorId);
    if (!sale) return;
    saleArticle = 'sealed_bag:' + flavorId;
    saleValue = sale.saleValue * state.settings[0].bagOunces;
    saleBasis = sale.saleBasis;
  };
  if (input.kind === 'served') {
    const ids = Array.isArray(input.flavorIds) ? [...new Set<string>(input.flavorIds)] : [];
    check(
      size &&
        ids.length >= 1 &&
        ids.length <= 2 &&
        ids.every((id) => state.flavors.some((f) => f.id === id && f.active)),
      'Selecciona tamaño y uno o dos sabores.',
    );
    // E-05: se botó el líquido (y los dulces) y se volvió a servir en el mismo vaso. El vaso no se
    // pierde y la venta sigue, así que no cuenta como venta perdida.
    const keptCup = input.keptCup === true;
    if (!keptCup) add('cup:' + size.id, size.cups * qty);
    for (const id of ids) add('liquid:' + id, (size.ounces * qty) / ids.length);
    const alcohol = ids.some((id) => state.flavors.find((f) => f.id === id)?.alcohol);
    if (!keptCup) {
      saleArticle = 'cup:' + size.id;
      saleValue = ((alcohol ? size.alcoholPrice : size.plainPrice) ?? 0) / size.cups;
      saleBasis = `Precio de ${size.name} ${alcohol ? 'con licor' : 'sin licor'}`;
    }
    if (input.withCandy === true)
      for (const [id, n] of Object.entries(candyRecipe(state, size.id))) add(id, n * qty);
    description = `${qty} granizado(s) ${size.name} · ${ids.map((id) => state.flavors.find((f) => f.id === id)!.name).join(' / ')}${input.withCandy ? ' · con dulces' : ''}${keptCup ? ' · se conservó el vaso' : ''}`;
  } else if (input.kind === 'open_bag') {
    const fraction = Number(input.fraction);
    check(flavor && [1 / 8, 0.25, 0.5, 7 / 8].includes(fraction), 'Selecciona sabor y fracción derramada.');
    add('liquid:' + flavor.id, netBagOunces(state) * fraction);
    liquidSale(flavor.id);
    description = `Bolsa abierta · ${flavor.name} · ${fraction * 100}%`;
  } else if (input.kind === 'sealed_bag') {
    check(flavor, 'Selecciona el sabor.');
    add('sealed_bag:' + flavor.id, qty);
    bagSale(flavor.id);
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
    if (String(input.article).startsWith('liquid:')) liquidSale(String(input.article).slice(7));
    if (String(input.article).startsWith('sealed_bag:')) bagSale(String(input.article).slice(11));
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
  return {
    components,
    unitCosts,
    estimatedCost,
    costMissing,
    photoRequired,
    description,
    ...(saleArticle && { saleArticle, saleValue, saleBasis }),
  };
}
export function prepareReportedLoss(
  state: State,
  input: Record<string, any>,
  at: string,
  options?: { reportedAt: string; employeePreview: boolean },
): ReportedLoss {
  const preview = lossPreview(state, input, at);
  const timed = input.occurredOn !== undefined || input.occurredTime !== undefined;
  let from: number;
  let until: number;
  if (timed) {
    const reportedAt = options?.reportedAt ?? at;
    const today = businessDay(reportedAt);
    check(input.occurredOn === today || input.occurredOn === addDays(today, -1), 'Selecciona hoy o ayer.');
    check(
      typeof input.occurredTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.occurredTime),
      'Indica una hora de Colombia entre 00:00 y 23:59.',
    );
    from = until = Date.parse(`${input.occurredOn}T${input.occurredTime}:00-05:00`);
    check(until <= Date.parse(reportedAt), 'La hora de la pérdida no puede estar en el futuro.');
    check(
      lossReasons(input.kind, input.article).some(({ value }) => value === input.reasonType),
      'Selecciona un motivo válido para este artículo.',
    );
  } else {
    from = Date.parse(input.from);
    until = Date.parse(input.until);
    const reported = Date.parse(at);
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
  }
  check(
    String(input.notes ?? '').length <= 1500 &&
      String(input.reasonOther ?? '').length <= 500 &&
      String(input.what ?? '').length <= 500,
    'La descripción o nota es demasiado larga.',
  );
  // Solo texto cuenta como nota: un objeto, false, 0 o una lista no explican la falta de foto.
  const notes = typeof input.notes === 'string' ? input.notes.trim() : '',
    evidenceId = input.evidenceId ? String(input.evidenceId) : undefined;
  if (timed && input.reasonType === lossReasonLabels.other)
    check(typeof input.notes === 'string' && notes, 'Escribe una nota para el motivo Otro.');
  // AC-06 (29-dic): la foto se pide siempre, pero hay casos sin foto; entonces la nota es obligatoria.
  // Vale también para las pérdidas grandes, que antes exigían foto sí o sí.
  check(evidenceId || notes, 'Escribe una nota si no adjuntas foto.');
  return {
    ...preview,
    kind: input.kind,
    reason: !timed && input.reasonType === 'Otro' ? input.reasonOther.trim() : input.reasonType,
    ...(timed && { reasonType: input.reasonType, occurredAt: new Date(from).toISOString() }),
    from: new Date(from).toISOString(),
    until: new Date(until).toISOString(),
    notes,
    evidenceId,
  };
}
