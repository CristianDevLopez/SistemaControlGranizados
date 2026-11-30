import { assert, articles, eventId, quantity, stockBalances, cashExpected } from './engine.ts';
import { candies, componentCost } from './v4-catalog.ts';
import { hasPermission } from './access.ts';
import { v4Move, v4Note, v4Notify, addMerma, type V4Context } from './v4-runtime.ts';
import type { State, Count } from './types.ts';

export interface CandyPresentation {
  id: string;
  candyId: string;
  name: string;
  contents: number;
  cost: number;
  active: boolean;
}
export interface V5InventorySettings {
  activatedAt?: string;
  referenceCountId?: string;
  presentations?: CandyPresentation[];
  machines?: { id: string; name: string; flavorId: string; liters: number }[];
  bagLossOunces?: number;
  supplyCatalog?: { id: string; name: string; contents: number; cost: number; active: boolean }[];
  deliveryDays?: number;
  safetyDays?: number;
  candyAlertsEnabled?: boolean;
  scheduledCatalog?: { id: string; effectiveAt: string; by: string; payload: Record<string, unknown> }[];
}
export const packageArticle = (id: string) => 'candy_pack:' + id;
export const isGlobalCountApproved = (state: State, count: Count) =>
  !!count.global &&
  !count.revisesId &&
  state.requests.some(
    (r) => r.type === 'difference' && r.referenceId === count.id && r.status === 'approved',
  );
export function presentations(state: State): CandyPresentation[] {
  const configured = state.settings[0].v5?.presentations ?? [];
  return [
    ...configured,
    ...candies(state)
      .filter((c) => !configured.some((p) => p.candyId === c.id))
      .map((c) => ({
        id: c.id,
        candyId: c.id,
        name: c.name,
        contents: c.id === 'supply:minichicles' ? 35.27 : c.perBag,
        cost: c.cost,
        active: c.active !== false,
      })),
  ];
}
export const machines = (state: State) =>
  state.settings[0].v5?.machines ??
  state.flavors.filter((f) => f.active).map((f) => ({ id: f.id, name: f.name, flavorId: f.id, liters: 12 }));
export const machineFractions = [0, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1];
export function globalArticles(state: State) {
  const candyIds = new Set(candies(state).map((c) => c.id));
  return articles(state).filter(
    (a) =>
      !candyIds.has(a.id) &&
      (!a.id.startsWith('candy_pack:') ||
        presentations(state).some(
          (p) => packageArticle(p.id) === a.id && (p.active || (stockBalances(state)[a.id] ?? 0) > 0),
        )),
  );
}
export function applyInventoryV5(ctx: V4Context) {
  const { state, actor, command, at } = ctx,
    p = command.payload as Record<string, any>;
  const config = (state.settings[0].v5 ??= {});
  if (p.action === 'global_count') {
    const shift = state.shifts.find((s) => s.id === p.shiftId && s.status === 'open');
    assert(
      shift && (actor.role === 'admin' || (shift.cashierId === actor.id && hasPermission(actor, 'shifts'))),
      'El arqueo corresponde al responsable del turno.',
      'FORBIDDEN',
    );
    if (shift.v5GlobalStatus === 'approved') {
      shift.v5GlobalRequestId = undefined;
      shift.v5GlobalCountIds = [];
    }
    assert(!shift.v5GlobalRequestId, 'El arqueo ya espera revisión.');
    shift.v5GlobalStatus = 'counting';
    const previous = (shift.v5GlobalCountIds ??= []);
    assert(previous.length < 2, 'Los dos conteos ya fueron presentados.');
    const items: Record<string, number> = {},
      levels: Record<string, number> = {};
    for (const a of globalArticles(state).filter((a) => !a.id.startsWith('liquid:'))) {
      const n = quantity(p.items?.[a.id], a.name, 1000000, true);
      assert(Number.isInteger(n), 'Cuenta paquetes o unidades enteras.');
      items[a.id] = n;
    }
    for (const m of machines(state)) {
      const fraction = Number(p.machineLevels?.[m.id]);
      assert(machineFractions.includes(fraction), 'Selecciona el nivel de ' + m.name);
      levels[m.id] = fraction;
      const article = 'liquid:' + m.flavorId;
      items[article] = (items[article] ?? 0) + Math.round(m.liters * fraction * 33.8140227 * 100) / 100;
    }
    const balances = stockBalances(state),
      cash = quantity(p.cash, 'Efectivo', 1000000000, true);
    const expectedCash = cashExpected(state, shift.id);
    const differences = Object.fromEntries(
      Object.entries(items).map(([id, n]) => [id, n - (balances[id] ?? 0)]),
    );
    const id = eventId(command, 'global-count');
    state.counts.push({
      id,
      kind: shift.openingCountId ? 'audit' : 'opening',
      global: true,
      globalBatchId: previous[0] ?? id,
      shiftId: shift.id,
      by: actor.id,
      at,
      blindAttempt: previous.length ? 2 : 1,
      cash,
      expectedCash,
      difference: cash - expectedCash,
      items,
      expectedItems: balances,
      differences,
      machineLevels: levels,
      stockEventIds: [
        ...new Set(state.stock.filter((m) => Date.parse(m.at) === Date.parse(at)).map((m) => m.eventId)),
      ],
      itemLabels: Object.fromEntries(globalArticles(state).map((a) => [a.id, a.name])),
      notes: String(p.notes ?? ''),
    });
    previous.push(id);
    if (
      previous.length === 1 &&
      (cash !== expectedCash || Object.values(differences).some((n) => Math.abs(n) > 0.01))
    )
      return { referenceId: id, message: 'Primer arqueo guardado. Repite el conteo viendo los esperados.' };
    const requestId = eventId(command, 'global-review');
    state.requests.push({
      id: requestId,
      type: 'difference',
      referenceId: id,
      by: actor.id,
      at,
      status: 'pending',
      notes: 'Arqueo global por aprobar',
    });
    shift.v5GlobalRequestId = requestId;
    shift.v5GlobalStatus = 'review';
    shift.blindOpening = { ...shift.blindOpening, status: 'review' };
    return { referenceId: id, message: 'Arqueo enviado. Otro administrador debe aprobarlo.' };
  }
  if (p.action === 'register_article') {
    assert(
      actor.role === 'admin' ||
        (actor.primary &&
          hasPermission(actor, 'expenses') &&
          state.shifts.some((s) => s.status === 'open' && s.cashierId === actor.id)),
      'La compra corresponde al administrador o al responsable de caja.',
      'FORBIDDEN',
    );
    const id = 'supply:' + eventId(command, 'new-article'),
      name = v4Note(p.name);
    const contents = quantity(p.contents, 'Contenido del paquete', 1000000),
      cost = quantity(p.cost, 'Costo', 1000000000, true);
    if (p.category === 'Dulces') {
      assert(['unidades', 'oz', 'g'].includes(p.unit), 'Unidad base inválida.');
      (state.settings[0].v4 ??= {}).candies = [
        ...candies(state),
        { id, name, unit: p.unit, perBag: contents, cost, active: false },
      ];
    } else {
      assert(p.category === 'Insumos', 'Categoría inválida.');
      (config.supplyCatalog ??= []).push({ id, name, contents, cost, active: false });
    }
    return {
      referenceId: p.category === 'Dulces' ? packageArticle(id) : id,
      message: 'Artículo registrado para la compra. Su activación requiere aprobación administrativa.',
    };
  }
  assert(actor.role === 'admin', 'Esta operación requiere un administrador.', 'FORBIDDEN');
  if (p.action === 'global_review') {
    const request = state.requests.find((r) => r.id === p.requestId && r.status === 'pending');
    const count = state.counts.find((c) => c.id === request?.referenceId && c.global);
    const shift = state.shifts.find((s) => s.id === count?.shiftId);
    assert(request && count && shift, 'Arqueo pendiente no disponible.');
    assert(request.by !== actor.id, 'Otro administrador debe aprobar el conteo.', 'FORBIDDEN');
    const notes = v4Note(p.notes);
    assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
    request.status = p.approve === true ? 'approved' : 'rejected';
    request.reviewedBy = actor.id;
    request.reviewedAt = at;
    request.resolutionNotes = notes;
    if (p.approve !== true) {
      shift.v5GlobalRequestId = undefined;
      shift.v5GlobalCountIds = [];
      shift.blindOpening = { ...shift.blindOpening, status: 'pending' };
      return { message: 'Arqueo rechazado. El responsable debe contar de nuevo.' };
    }
    for (const [article, n] of Object.entries(count.items))
      v4Move(ctx, article, n - (count.expectedItems?.[article] ?? 0), 'audit_adjustment', count.id);
    shift.v5GlobalStatus = 'approved';
    if (!shift.openingCountId) {
      shift.openingCountId = count.id;
      shift.base = count.cash ?? 0;
    } else if (count.difference && count.difference < 0)
      addMerma(ctx, {
        type: 'Efectivo',
        article: 'cash',
        quantity: -count.difference,
        unitCost: 1,
        saleValue: 1,
        shiftId: shift.id,
        sourceId: count.id,
      });
    const prior = state.shifts.find((s) => s.id === shift.reconcileClosingId);
    if (prior?.closingReview?.inventoryVerification?.status === 'pending')
      prior.closingReview.inventoryVerification = { status: 'verified', countId: count.id };
    shift.blindOpening = { ...shift.blindOpening, status: 'reviewed' };
    if (p.reference === true) setInventoryReference(ctx, count);
    return { message: 'Arqueo aprobado' + (p.reference === true ? ' y elegido como referencia.' : '.') };
  }
  if (p.action === 'inventory_reference') {
    const count = state.counts.find((c) => c.id === p.countId && isGlobalCountApproved(state, c));
    assert(count, 'Selecciona un arqueo global aprobado.');
    setInventoryReference(ctx, count);
    return { message: 'Nueva referencia de inventario seleccionada.' };
  }
  if (p.action === 'inventory_configure') {
    if (p.machines !== undefined) {
      assert(
        Array.isArray(p.machines) && p.machines.length > 0 && p.machines.length <= 50,
        'Máquinas inválidas.',
      );
      assert(
        new Set(p.machines.map((m: any) => m.id)).size === p.machines.length,
        'Identificadores de tanque repetidos.',
      );
      config.machines = p.machines.map((m: any) => {
        assert(
          state.flavors.some((f) => f.id === m.flavorId),
          'Sabor de máquina desconocido.',
        );
        return {
          id: v4Note(m.id),
          name: v4Note(m.name),
          flavorId: m.flavorId,
          liters: quantity(m.liters, 'Capacidad', 100),
        };
      });
    }
    for (const key of ['bagLossOunces', 'deliveryDays', 'safetyDays'] as const)
      if (p[key] !== undefined)
        config[key] = quantity(
          p[key],
          key,
          key === 'bagLossOunces' ? state.settings[0].bagOunces : 365,
          true,
        );
    if (p.candyAlertsEnabled !== undefined) config.candyAlertsEnabled = p.candyAlertsEnabled === true;
    return { message: 'Configuración de inventario guardada.' };
  }
  if (p.action === 'supply_catalog') {
    const entry = config.supplyCatalog?.find((c) => c.id === p.id);
    assert(entry, 'Insumo desconocido.');
    entry.name = v4Note(p.name);
    entry.contents = quantity(p.contents, 'Contenido del paquete', 1000000);
    entry.cost = quantity(p.cost, 'Costo', 1000000000, true);
    entry.active = p.active === true;
    return { referenceId: entry.id, message: 'Insumo actualizado.' };
  }
  if (p.action === 'presentation') {
    const candy = candies(state).find((c) => c.id === p.candyId);
    assert(candy, 'Dulce desconocido.');
    const list = structuredClone(presentations(state)),
      id = String(p.id ?? 'presentation:' + eventId(command, 'presentation'));
    const next = {
      id,
      candyId: candy.id,
      name: v4Note(p.name),
      contents: quantity(p.contents, 'Contenido del paquete', 1000000),
      cost: quantity(p.cost, 'Costo del paquete', 1000000000, true),
      active: p.active !== false,
    };
    const old = list.findIndex((item) => item.id === id);
    if (old < 0) list.push(next);
    else list[old] = next;
    config.presentations = list;
    return { referenceId: id, message: 'Presentación guardada.' };
  }
  throw new Error('Operación de inventario desconocida.');
}
export function openCandyPackage(ctx: V4Context) {
  const { state, actor, command, at } = ctx,
    p = command.payload as Record<string, any>;
  assert(state.settings[0].v5?.activatedAt, 'Aprueba primero el arqueo global de referencia.');
  const shift = state.shifts.find((s) => s.id === p.shiftId && s.status === 'open');
  assert(
    shift && hasPermission(actor, 'inventory') && (actor.role === 'admin' || shift.cashierId === actor.id),
    'Sin permiso para abrir el paquete.',
    'FORBIDDEN',
  );
  const presentation = presentations(state).find((c) => c.id === p.presentationId && c.active);
  assert(presentation, 'Presentación no disponible.');
  const balances = stockBalances(state),
    sealed = packageArticle(presentation.id);
  assert((balances[sealed] ?? 0) >= 1, 'No quedan paquetes cerrados. Registra la recepción o un conteo.');
  const previous = state.bags
    .filter((b) => b.candyLot?.candyId === presentation.candyId && !b.voidedAt && !b.exhaustedAt)
    .at(-1);
  const remaining = balances[presentation.candyId] ?? 0;
  if (previous?.candyLot) {
    previous.exhaustedAt = at;
    const history = state.bags.filter(
      (b) =>
        b.id !== previous.id && b.candyLot?.candyId === presentation.candyId && b.candyLot.loss !== undefined,
    );
    const total = history.reduce((n, b) => n + b.ounces, 0),
      normal = total ? history.reduce((n, b) => n + (b.candyLot?.loss ?? 0), 0) / total : 0;
    if (
      state.settings[0].v5?.candyAlertsEnabled &&
      history.length >= 3 &&
      remaining / previous.ounces > normal + (state.settings[0].v4?.candyTolerance ?? 0.1)
    )
      v4Notify(
        ctx,
        'rendimiento_dulces',
        presentation.name +
          ' terminó antes de lo normal. Merma ' +
          Math.round((100 * remaining) / previous.ounces) +
          '% · promedio histórico ' +
          Math.round(100 * normal) +
          '%.',
        previous.id,
      );
    previous.candyLot.sold = Math.max(0, previous.ounces - remaining);
    previous.candyLot.loss = Math.max(0, remaining);
    if (remaining > 0)
      addMerma(ctx, {
        type: 'Dulces',
        article: presentation.candyId,
        quantity: remaining,
        unitCost: previous.candyLot.unitCost,
        saleValue: 0,
        shiftId: shift.id,
        sourceId: previous.id,
      });
  }
  v4Move(ctx, presentation.candyId, -remaining, 'candy_lot_balance', previous?.id ?? shift.id);
  v4Move(ctx, sealed, -1, 'open_candy', shift.id);
  v4Move(ctx, presentation.candyId, presentation.contents, 'open_candy', shift.id);
  const unitCost = componentCost(state, sealed, at) ?? presentation.cost;
  const id = eventId(command, 'candy-lot');
  state.bags.push({
    id,
    flavorId: 'candy:' + presentation.candyId,
    ounces: presentation.contents,
    openedAt: at,
    by: actor.id,
    shiftId: shift.id,
    candyLot: {
      candyId: presentation.candyId,
      presentationId: presentation.id,
      unitCost: unitCost / presentation.contents,
    },
  });
  return {
    referenceId: id,
    message: 'Paquete abierto. El consumo de la receta se descontará automáticamente.',
  };
}

export function monthlyOrder(state: State, at: string) {
  const from = state.settings[0].v5?.activatedAt;
  if (!from) return [];
  const balances = stockBalances(state),
    config = state.settings[0].v5!;
  const elapsed = Math.max(1, (Date.parse(at) - Date.parse(from)) / 86400000);
  const horizon = 31 + (config.deliveryDays ?? 0) + (config.safetyDays ?? 0);
  const candyIds = new Set(candies(state).map((c) => c.id));
  return articles(state)
    .filter((a) => !a.id.startsWith('liquid:') && !a.id.startsWith('cup:') && !candyIds.has(a.id))
    .map((a) => {
      const relevant = state.stock.filter(
        (m) =>
          m.article === a.id &&
          !(
            m.reason === 'audit_adjustment' &&
            [config.referenceCountId, state.settings[0].rehearsalBaseline?.countId].includes(m.referenceId)
          ) &&
          m.at > from &&
          m.at <= at &&
          [
            'open_bag',
            'open_package',
            'open_candy',
            'delivery',
            'replacement_delivery',
            'void_return',
            'closing_sale',
            'closing_void',
            ...(a.id.startsWith('supply:') ? ['audit_adjustment'] : []),
          ].includes(m.reason),
      );
      const used = Math.max(0, -relevant.reduce((n, m) => n + m.quantity, 0));
      const daily = used / elapsed;
      const balance = balances[a.id] ?? 0;
      return {
        ...a,
        daily,
        balance,
        days: daily > 0 ? balance / daily : null,
        suggested: relevant.length ? Math.max(0, Math.ceil(daily * horizon - balance)) : null,
      };
    });
}

export function setInventoryReference(ctx: V4Context, count: Count) {
  const { state, command, actor, at } = ctx,
    config = (state.settings[0].v5 ??= {});
  const cutoff = count.cutoffAt ?? count.at;
  assert(
    !state.settings[0].rehearsalBaseline || cutoff > state.settings[0].rehearsalBaseline!.at,
    'Elige una referencia posterior.',
  );
  const wasActive = !!config.activatedAt;
  const items: Record<string, number> = { ...count.items, copita: 0 };
  for (const c of candies(state)) items[c.id] = wasActive ? (count.expectedItems?.[c.id] ?? 0) : 0;
  const baselineId = eventId(command, 'global-baseline');
  state.counts.push({
    ...structuredClone(count),
    id: baselineId,
    kind: 'audit',
    by: actor.id,
    revisesId: count.id,
    receivedAt: at,
    items,
    notes: 'Referencia aprobada del arqueo global',
  });
  state.settings[0].rehearsalBaseline = { countId: baselineId, at: cutoff, by: actor.id };
  config.activatedAt = cutoff;
  config.referenceCountId = count.id;
  config.presentations ??= presentations(state);
  for (const article of Object.keys(count.items).filter((id) => id.startsWith('supply:')))
    (state.settings[0].supplies ??= {})[article] = { unit: 'paquetes', initialized: true };
}
