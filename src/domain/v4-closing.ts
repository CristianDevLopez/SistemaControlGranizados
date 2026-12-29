import { shiftOperatorId } from './access.ts';
import {
  assert,
  articles,
  closingExpectedCash,
  eventId,
  money,
  pendingCashExpenses,
  quantity,
} from './engine.ts';
import {
  v4Move,
  v4Note,
  v4Notify,
  countMermas,
  addMerma,
  servedCupLoss,
  unmeasuredServedComponents,
  finishV4,
  type V4Context,
} from './v4-runtime.ts';
import type { ClosingProposal } from './v4-types.ts';
import type { Count, Order, Shift, State } from './types.ts';
import { priceAdditions, additionsTotal } from './additions.ts';
import { hasAlcohol, liquidPortions } from './flavors.ts';
import { candyRecipe, additionRecipe, componentCost } from './v4-catalog.ts';
import { presentations, packageArticle, reconcileSealedBags } from './v5-inventory.ts';
import { candies } from './v4-catalog.ts';
import { purchaseAdjustedCount } from './expense-correction.ts';
import { damageTotals, pendingDamage, rejectedAwaitingReview } from './pending-damage.ts';
import { rejectedVoids } from './pending-void.ts';
import { closingCupPackageHints, packageHintCorrections } from './closing-hints.ts';
import {
  approveTurnCorrection,
  assertOpeningReviewed,
  inventoryCountedAfter,
  stageTurnCorrection,
} from './turn-correction.ts';
import { isConsumableSupply } from './supplies.ts';
import { currentPayments, paymentMethod } from './payment-methods.ts';
import { coverTurnShortage, resolvePackageLoss } from './mermas.ts';

function applyLateDamage(
  state: State,
  shiftId: string,
  cutoff: string,
  expected: Record<string, number>,
  explained: Count['explainedDamage'] = {},
) {
  const late: Record<string, number> = {};
  // Los daños que el conteo ya dio por explicados no se descuentan otra vez.
  const damageIds = new Set(
    state.requests
      .filter((r) => r.type === 'damage' && r.referenceId === shiftId && !explained[r.id])
      .map((r) => r.id),
  );
  if (!damageIds.size) return late;
  // Una referencia repetida conserva la primera recepción, igual que la búsqueda original.
  const received = new Map<string, string>();
  for (const { eventId, receivedAt } of state.audit)
    if (!received.has(eventId)) received.set(eventId, receivedAt);
  for (const movement of state.stock) {
    if (
      !['approved_damage', 'reported_loss'].includes(movement.reason) ||
      !damageIds.has(movement.referenceId) ||
      !Object.hasOwn(expected, movement.article)
    )
      continue;
    const receivedAt = received.get(movement.eventId);
    if (receivedAt && receivedAt > cutoff) {
      expected[movement.article] += movement.quantity;
      late[movement.article] = (late[movement.article] ?? 0) + movement.quantity;
    }
  }
  return late;
}

export function closingProposal(ctx: V4Context) {
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  if (p.turnCorrection === true) return stageTurnCorrection(ctx);
  const shift = state.shifts.find((s) => s.id === p.shiftId),
    staged = ctx.approvedClosing ? shift?.v4Reviews?.at(-1) : undefined;
  assert(shift, 'Turno no disponible.');
  assert(!shift.closingArchive, 'Este cierre está archivado y no admite nuevos ajustes.');
  assert(!shift.closingReview?.automatic, 'El cierre automático ya quedó aprobado. Usa Corregir este turno.');
  assert(
    shift.status === 'closed',
    'Falta enviar el cierre. El cajero debe confirmar la entrega de efectivo en Turno y caja.',
  );
  assert(shiftOperatorId(shift) !== actor.id, 'Otro administrador debe revisar el cierre.', 'FORBIDDEN');
  assert(
    pendingCashExpenses(state, shift.id).length === 0,
    'Resuelve los gastos en efectivo pendientes antes de aprobar el cierre.',
  );
  if (ctx.approvedClosing) assert(staged?.stagedCommand, 'La propuesta pendiente no tiene comando original.');
  assert(
    ctx.approvedClosing || !shift.v4Reviews?.some((r) => r.status !== 'rejected'),
    'El cierre ya tiene una propuesta vigente.',
  );
  const originalState = ctx.approvedClosing ? undefined : structuredClone(state);
  const employee = state.counts.find((c) => c.id === shift.closingCountId);
  assert(employee, 'Conteo original no disponible.');
  const adjustedEmployee = purchaseAdjustedCount(state, employee);
  const notes = v4Note(p.notes),
    id = staged?.id ?? eventId(command, 'closing-proposal');
  const proposal: ClosingProposal = {
    id,
    commandId: command.id,
    openingIds: [],
    corrections: structuredClone(p.corrections ?? []),
    version: staged?.version ?? (shift.v4Reviews?.length ?? 0) + 1,
    by: staged?.by ?? actor.id,
    at: staged?.at ?? at,
    notes: staged?.notes ?? notes,
    status: 'approved',
    count: structuredClone(employee),
    employeeCountId: employee.id,
    stockIds: [],
    orderIds: [],
    paymentIds: [],
    before: { orders: [], payments: [], stock: [], packages: [], bags: [] },
    expected: {
      cash: closingExpectedCash(state, shift, employee),
      items: { ...adjustedEmployee.expectedItems },
    },
    adjust: p.adjust !== false,
    ...(staged?.stagedCommand ? { stagedCommand: structuredClone(staged.stagedCommand) } : {}),
  };
  // Daños aprobados después del conteo que ya bajaron el inventario.
  const lateDamage = applyLateDamage(
    state,
    shift.id,
    employee.receivedAt ?? employee.at,
    proposal.expected.items,
    employee.explainedDamage,
  );
  // Un cierre contado antes de este cambio no dio por explicados los daños del turno que ya estaban
  // reportados y siguen pendientes: se explican ahora, igual que en un conteo nuevo.
  const countedAt = employee.cutoffAt ?? employee.at;
  const lateExplained = Object.fromEntries(
    Object.entries(pendingDamage(state, Object.keys(employee.items))).filter(([requestId]) => {
      const request = state.requests.find((item) => item.id === requestId);
      return (
        request?.referenceId === shift.id && !employee.explainedDamage?.[requestId] && request.at <= countedAt
      );
    }),
  );
  const nowExplained = damageTotals(lateExplained);
  for (const [article, n] of Object.entries(nowExplained))
    if (Object.hasOwn(proposal.expected.items, article)) proposal.expected.items[article] -= n;
  // Daños que el conteo daba por explicados y se rechazaron antes de esta revisión: el inventario ya
  // bajó al rechazar, pero la merma se decide aquí, con el conteo definitivo (el admin puede
  // corregirlo). Se esperan otra vez y la merma del cierre queda en lo que de verdad falta.
  const rejectedBeforeReview = rejectedAwaitingReview(state, employee);
  for (const requestId of rejectedBeforeReview)
    for (const [article, n] of Object.entries(employee.explainedDamage![requestId]))
      if (Object.hasOwn(proposal.expected.items, article)) proposal.expected.items[article] += n;
  const explainedDamage = Object.fromEntries(
    Object.entries({ ...employee.explainedDamage, ...lateExplained }).filter(
      ([requestId]) => !rejectedBeforeReview.includes(requestId),
    ),
  );
  // Anulaciones que el conteo esperaba en el local y se rechazaron antes de esta revisión: la venta
  // sigue, así que ya no se esperan. El inventario ya volvió a lo contado al rechazar (pending-void.ts).
  const voidsRejected = rejectedVoids(state, employee);
  for (const requestId of voidsRejected)
    for (const [article, n] of Object.entries(employee.explainedVoids![requestId]))
      if (Object.hasOwn(proposal.expected.items, article)) proposal.expected.items[article] -= n;
  const explainedVoids = Object.fromEntries(
    Object.entries(employee.explainedVoids ?? {}).filter(([requestId]) => !voidsRejected.includes(requestId)),
  );
  const oldStock = new Set(state.stock.map((m) => m.id)),
    oldOrders = new Set(state.orders.map((o) => o.id)),
    oldPayments = new Set(state.payments.map((x) => x.id));
  const corrections = Array.isArray(p.corrections) ? p.corrections : [];
  applyClosingCorrections(ctx, shift, employee, proposal, corrections);
  for (const movement of state.stock.filter((m) => !oldStock.has(m.id)))
    if (Object.hasOwn(employee.items, movement.article)) {
      proposal.expected.items[movement.article] =
        (proposal.expected.items[movement.article] ?? 0) + movement.quantity;
      v4Move(ctx, movement.article, -movement.quantity, 'closing_explanation', id, movement.id);
    }
  // Sin v5 el conteo ya ajustó el inventario al cerrar el turno: se devuelve lo explicado para que
  // el inventario quede, como en un conteo nuevo, en lo contado más lo dañado pendiente.
  if (shift.v4EmployeeAdjusted)
    for (const [article, n] of Object.entries(nowExplained))
      v4Move(ctx, article, n, 'damage_pending_restored', id);
  proposal.count = {
    ...structuredClone(employee),
    id: eventId(command, 'admin-count'),
    by: actor.id,
    at,
    revisesId: employee.id,
    ...(adjustedEmployee !== employee
      ? { cutoffAt: employee.cutoffAt ?? employee.at, stockEventIds: adjustedEmployee.stockEventIds }
      : {}),
    notes,
    expectedCash: proposal.expected.cash,
    expectedItems: proposal.expected.items,
    explainedDamage: Object.keys(explainedDamage).length ? explainedDamage : undefined,
    explainedVoids: Object.keys(explainedVoids).length ? explainedVoids : undefined,
  };
  // Una anulación pendiente al contar que se rechazó: la venta sigue y su comprobante se espera otra vez.
  for (const [requestId, transfers] of Object.entries(employee.voidTransfers ?? {})) {
    if (state.requests.find((request) => request.id === requestId)?.status !== 'rejected') continue;
    const expected = { ...proposal.count.expectedPayments };
    const differences = { ...proposal.count.paymentDifferences };
    for (const [key, amount] of Object.entries(transfers)) {
      expected[key] = (expected[key] ?? 0) + amount;
      differences[key] = (proposal.count.payments?.[key] ?? 0) - expected[key];
    }
    proposal.count.expectedPayments = expected;
    proposal.count.paymentDifferences = differences;
  }
  if (p.cash !== undefined && p.cash !== null && p.cash !== '') {
    const cash = money(p.cash, 'Conteo de efectivo', true);
    if (cash !== employee.cash) proposal.status = 'pending';
    proposal.count.cash = cash;
  }
  for (const [article, value] of Object.entries(p.items ?? {})) {
    assert(Object.hasOwn(employee.items, article), 'Artículo no incluido en el conteo.');
    const n = quantity(value, 'Conteo del administrador', 1000000, true);
    if (n !== employee.items[article]) proposal.status = 'pending';
    proposal.count.items[article] = n;
    if (proposal.adjust) v4Move(ctx, article, n - employee.items[article], 'admin_count', id);
  }
  if (p.expectedPreview)
    assert(
      p.expectedPreview.cash === proposal.expected.cash &&
        Object.entries(proposal.expected.items).every(([id, n]) => p.expectedPreview.items?.[id] === n),
      'El cierre cambió. Revisa de nuevo la propuesta.',
      'CLOSING_CHANGED',
    );
  proposal.count.differences = Object.fromEntries(
    Object.entries(proposal.count.items).map(([article, n]) => [
      article,
      n - (proposal.expected.items[article] ?? 0),
    ]),
  );
  proposal.count.difference = (proposal.count.cash ?? 0) - proposal.expected.cash;
  if (p.recoverable !== undefined) {
    assert(
      p.recoverable && typeof p.recoverable === 'object' && !Array.isArray(p.recoverable),
      'Indica si cada faltante se puede recuperar.',
    );
    assert(
      Object.entries(p.recoverable).every(
        ([article, value]) =>
          typeof value === 'boolean' &&
          (article === 'cash'
            ? proposal.count.difference! < 0
            : (proposal.count.differences?.[article] ?? 0) < 0),
      ),
      'Indica si se puede recuperar solo para los faltantes de este conteo.',
    );
    proposal.recoverable = { ...p.recoverable };
  }
  if (proposal.adjust && state.settings[0].v5?.activatedAt && !shift.v4EmployeeAdjusted) {
    const correctedBags = reconcileSealedBags(ctx, {
      ...proposal.count,
      cutoffAt: employee.cutoffAt ?? employee.at,
      expectedItems: proposal.expected.items,
    });
    // Un daño aprobado después del conteo ya bajó el inventario: no se ajusta otra vez.
    for (const [article, delta] of Object.entries(adjustedEmployee.differences ?? {}))
      v4Move(
        ctx,
        article,
        delta - (lateDamage[article] ?? 0) + (nowExplained[article] ?? 0) - (correctedBags[article] ?? 0),
        'approved_employee_count',
        proposal.id,
      );
    shift.v4EmployeeAdjusted = true;
    proposal.appliedEmployeeCount = true;
  }
  if (ctx.approvedClosing) proposal.status = 'approved';
  const mustStage = proposal.status === 'pending' && !ctx.approvedClosing;
  if (mustStage) {
    proposal.stagedCommand = structuredClone(command);
    assert(originalState, 'No se pudo preparar la propuesta de cierre.');
    // La copia es privada de esta propuesta y solo se restaura una vez.
    Object.assign(state, originalState);
    const restoredShift = state.shifts.find((s) => s.id === p.shiftId);
    assert(restoredShift, 'Turno no disponible.');
    restoredShift.v4Reviews = [...(restoredShift.v4Reviews ?? []), proposal];
    restoredShift.closingReview = { ...restoredShift.closingReview, status: 'pending' };
    v4Notify(
      ctx,
      'cierre_resuelto',
      'Cierre enviado a revisión · pendiente de otro administrador',
      restoredShift.id,
    );
    return {
      referenceId: proposal.id,
      message: 'Enviado a otro admin. El cierre se confirma cuando lo apruebe.',
    };
  }
  state.counts.push(proposal.count);
  if (proposal.adjust) countMermas(ctx, proposal.count, id, false, proposal.recoverable);
  // Hueco 2: el faltante de efectivo no depende de verificar el inventario. Se registra al confirmar
  // el cierre; la verificación de la apertura solo lo recalcula (v4-runtime, finishV4).
  else countMermas(ctx, { ...proposal.count, differences: {} }, id, false, proposal.recoverable);
  proposal.stockIds = state.stock.filter((m) => !oldStock.has(m.id)).map((m) => m.id);
  proposal.orderIds = state.orders.filter((o) => !oldOrders.has(o.id)).map((o) => o.id);
  proposal.paymentIds = state.payments.filter((x) => !oldPayments.has(x.id)).map((x) => x.id);
  if (ctx.approvedClosing && staged) {
    const index = (shift.v4Reviews ?? []).findIndex((item) => item.id === staged.id);
    if (index >= 0) shift.v4Reviews![index] = proposal;
    else (shift.v4Reviews ??= []).push(proposal);
  } else (shift.v4Reviews ??= []).push(proposal);
  shift.closingReview = {
    handoffDifferences: { ...shift.handoffDifferences, ...shift.closingReview?.handoffDifferences },
    status: 'approved',
    countId: proposal.count.id,
    by: actor.id,
    at,
    notes,
    inventoryAdjustments: Object.fromEntries(
      Object.keys(proposal.count.items).flatMap((article) => {
        const delta = state.stock
          .filter(
            (item) =>
              item.referenceId === id &&
              item.article === article &&
              ['admin_count', 'approved_employee_count'].includes(item.reason),
          )
          .reduce((sum, item) => sum + item.quantity, 0);
        return delta ? [[article, delta]] : [];
      }),
    ),
    ...(!proposal.adjust ? { inventoryVerification: { status: 'pending' as const } } : {}),
  };
  if (!proposal.adjust)
    state.settings[0].nextOpeningAudit = {
      mode: 'full',
      cash: true,
      items: articles(state)
        .filter((a) => !isConsumableSupply(state, a.id))
        .map((a) => a.id),
      payments: [],
      by: actor.id,
      at,
    };
  v4Notify(ctx, 'cierre_resuelto', 'Cierre confirmado', shift.id);
  return { referenceId: proposal.id, message: 'Cierre confirmado.' };
}
export function applyClosingCorrections(
  ctx: V4Context,
  shift: Shift,
  employee: Count,
  proposal: ClosingProposal,
  corrections: Record<string, any>[],
) {
  const { state, command, actor, at } = ctx;
  const { id } = proposal;
  assert(corrections.length <= 100, 'Demasiadas correcciones.');
  const references = corrections.flatMap((c: Record<string, any>) =>
    c.lineId
      ? ['order:' + state.orders.find((o) => o.lines.some((l) => l.id === c.lineId))?.id]
      : c.orderId
        ? ['order:' + c.orderId]
        : c.openingId
          ? ['opening:' + c.openingId]
          : [],
  );
  assert(
    new Set(references).size === references.length,
    'Incluye una sola corrección por venta o apertura en cada propuesta.',
  );
  const packageHints = closingCupPackageHints(state, shift, employee, proposal.id);
  for (const article of new Set(
    corrections.filter((row) => row.packageHint === true).map((row) => row.article),
  )) {
    const hint = packageHints.find((row) => 'package:' + row.sizeId === article);
    const requested = corrections.filter(
      (row) => row.kind === 'opening_add' && row.article === article,
    ).length;
    assert(hint && requested <= hint.packages, 'La pista de paquetes ya no coincide con el conteo.');
  }
  for (let index = 0; index < corrections.length; index++) {
    const c = corrections[index];
    v4Note(c.notes);
    if (c.kind === 'opening_add') {
      assert(
        !candies(state).some((candy) => candy.id === c.article),
        'Los dulces no requieren registrar apertura de bolsa.',
      );
      assert(c.at >= shift.openedAt! && c.at <= (shift.closedAt ?? at), 'La hora debe pertenecer al turno.');
      const openingId = eventId(command, 'closing-opening:' + index);
      if (c.article.startsWith('candy_pack:')) {
        const presentation = presentations(state).find((p) => packageArticle(p.id) === c.article);
        assert(
          presentation && state.settings[0].v5?.activatedAt && c.at >= state.settings[0].v5.activatedAt,
          'La apertura corresponde al seguimiento por paquetes.',
        );
        v4Move(ctx, c.article, -1, 'closing_opening', id, String(index));
        v4Move(ctx, presentation.candyId, presentation.contents, 'closing_opening', id, String(index));
        const later = state.bags
          .filter((b) => b.candyLot?.candyId === presentation.candyId && b.openedAt > c.at)
          .sort((a, b) => a.openedAt.localeCompare(b.openedAt))[0];
        state.bags.push({
          id: openingId,
          flavorId: 'candy:' + presentation.candyId,
          ounces: presentation.contents,
          by: actor.id,
          openedAt: c.at,
          shiftId: shift.id,
          exhaustedAt: later?.openedAt,
          candyLot: {
            candyId: presentation.candyId,
            presentationId: presentation.id,
            unitCost: (componentCost(state, c.article, c.at) ?? presentation.cost) / presentation.contents,
          },
        });
      } else if (c.article.startsWith('package:')) {
        const size = state.sizes.find((s) => c.article === 'package:' + s.id);
        assert(size, 'Tamaño desconocido.');
        const need = packageHints.find((hint) => hint.sizeId === size.id)?.packages ?? 0;
        const alreadyRecorded = state.packages.some(
          (item) =>
            item.sizeId === size.id &&
            item.shiftId === shift.id &&
            !item.voidedAt &&
            !proposal.openingIds.includes(item.id) &&
            item.openedAt === c.at &&
            !!item.recordedAt &&
            item.recordedAt >= (shift.closedAt ?? at),
        );
        const requestedAtSameTime = corrections.filter(
          (item) => item.kind === 'opening_add' && item.article === c.article && item.at === c.at,
        ).length;
        assert(
          !alreadyRecorded || need >= requestedAtSameTime,
          'Ya se registró un paquete a esa hora. Indica la hora del nuevo paquete.',
        );
        v4Move(ctx, c.article, -1, 'closing_opening', id, String(index));
        v4Move(
          ctx,
          'cup:' + size.id,
          state.settings[0].cupPackageUnits,
          'closing_opening',
          id,
          String(index),
        );
        state.packages.push({
          id: openingId,
          sizeId: size.id,
          units: state.settings[0].cupPackageUnits,
          recordedAt: at,
          by: actor.id,
          openedAt: c.at,
          shiftId: shift.id,
        });
      } else if (c.article.startsWith('sealed_bag:')) {
        const flavor = state.flavors.find((f) => c.article === 'sealed_bag:' + f.id);
        assert(flavor, 'Sabor desconocido.');
        v4Move(ctx, c.article, -1, 'closing_opening', id, String(index));
        const ounces =
          state.settings[0].bagOunces -
          (state.settings[0].v5?.activatedAt ? (state.settings[0].v5.bagLossOunces ?? 2.9) : 0);
        v4Move(ctx, 'liquid:' + flavor.id, ounces, 'closing_opening', id, String(index));
        state.bags.push({
          id: openingId,
          flavorId: flavor.id,
          ounces,
          by: actor.id,
          openedAt: c.at,
          shiftId: shift.id,
        });
      } else v4Move(ctx, c.article, -quantity(c.quantity ?? 1), 'closing_opening', id, String(index));
      proposal.openingIds.push(openingId);
      proposal.status = 'pending';
    } else if (c.kind === 'opening_remove' || c.kind === 'opening_move') {
      const pack = state.packages.find((x) => x.id === c.openingId),
        bag = state.bags.find((x) => x.id === c.openingId);
      const opening = pack ?? bag;
      assert(opening && !opening.voidedAt && opening.shiftId === shift.id, 'Apertura no disponible.');
      if (pack) proposal.before.packages.push(structuredClone(pack));
      if (bag) proposal.before.bags.push(structuredClone(bag));
      const closed = pack
        ? 'package:' + pack.sizeId
        : bag?.candyLot
          ? packageArticle(bag.candyLot.presentationId)
          : 'sealed_bag:' + bag!.flavorId;
      const opened = pack
        ? 'cup:' + pack.sizeId
        : bag?.candyLot
          ? bag.candyLot.candyId
          : 'liquid:' + bag!.flavorId;
      const amount = pack ? pack.units : bag!.ounces;
      v4Move(ctx, closed, 1, 'closing_opening_removed', id, String(index));
      v4Move(ctx, opened, -amount, 'closing_opening_removed', id, String(index));
      opening.voidedAt = at;
      if (c.kind === 'opening_move') {
        const target = state.shifts.find((s) => s.id === c.targetShiftId);
        assert(
          target && target.id !== shift.id && c.at >= target.openedAt! && c.at <= (target.closedAt ?? at),
          'Turno y hora de destino inválidos.',
        );
        const moved = {
          ...opening,
          id: eventId(command, 'moved-opening:' + index),
          shiftId: target.id,
          openedAt: c.at,
          voidedAt: undefined,
        };
        if (pack) state.packages.push(moved as State['packages'][number]);
        else state.bags.push(moved as State['bags'][number]);
        proposal.openingIds.push(moved.id);
        // Trasladar el registro explica otro turno, sin volver a abrir físicamente el insumo.
      }
      proposal.status = 'pending';
    } else if (c.kind === 'sale_add') {
      const size = state.sizes.find((s) => s.id === c.sizeId && s.active);
      assert(size, 'Tamaño desconocido.');
      const flavors =
        c.flavorId === 'bomba'
          ? state.flavors.filter((f) => f.active && f.alcohol === !!c.alcohol)
          : state.flavors.filter((f) => f.id === c.flavorId && f.active);
      assert(flavors.length, 'Selecciona un sabor activo.');
      assert(
        flavors.every((f) => f.alcohol === !!c.alcohol),
        'El sabor debe corresponder al tipo con o sin licor elegido.',
      );
      const price = c.alcohol ? size.alcoholPrice : size.plainPrice;
      assert(price !== null && price > 0, 'Precio no configurado.');
      const oid = eventId(command, 'closing-order:' + index),
        lineId = eventId(command, 'closing-line:' + index);
      const order: Order = {
        id: oid,
        number: oid.slice(0, 8).toUpperCase(),
        shiftId: shift.id,
        sellerId: actor.id,
        lines: [
          {
            id: lineId,
            bomba: c.flavorId === 'bomba',
            flavorId: flavors[0].id,
            flavorIds: flavors.map((f) => f.id),
            sizeId: size.id,
            quantity: 1,
            delivered: 1,
            listPrice: price,
            unitPrice: price,
            discount: 0,
            consumptionIds: [],
            recipe: { ounces: size.ounces, cups: size.cups, beers: size.beers },
            candyRecipe: employee.candyRecipes?.[size.id],
          },
        ],
        tastings: [],
        status: 'paid',
        createdAt: employee.at,
        paidAt: employee.at,
        total:
          price +
          additionsTotal(
            priceAdditions(c.additions ?? [], employee.additionPrices ?? state.settings[0].candyPrices, true),
          ),
        additions: priceAdditions(
          c.additions ?? [],
          employee.additionPrices ?? state.settings[0].candyPrices,
          true,
        ),
        version: 1,
        origin: 'app',
        addedAtClosing: true,
      };
      order.additionConsumption = {};
      for (const addition of order.additions ?? [])
        for (const [id, q] of Object.entries(
          employee.additionRecipes?.[addition.id] ?? additionRecipe(state, addition.id),
        ))
          order.additionConsumption[id] = (order.additionConsumption[id] ?? 0) + q * addition.quantity;
      state.orders.push(order);
      v4Move(ctx, size.cups ? 'cup:' + size.id : 'nevera', -1, 'closing_sale', oid);
      for (const flavor of flavors)
        v4Move(ctx, 'liquid:' + flavor.id, -size.ounces / flavors.length, 'closing_sale', oid);
      if (c.alcohol && size.beers) v4Move(ctx, 'coronita', -size.beers, 'closing_sale', oid);
      const transfer = c.method === 'transfer';
      assert(
        !transfer || state.locations.some((l) => l.id === c.accountId && l.active && l.type === 'bank'),
        'Selecciona una cuenta bancaria.',
      );
      assert(!transfer || c.verified === true, 'Verifica el ingreso de la transferencia.');
      state.payments.push({
        id: eventId(command, 'closing-payment:' + index),
        orderId: oid,
        shiftId: shift.id,
        cashierId: actor.id,
        amount: order.total,
        type: 'cash',
        method: transfer ? 'transfer' : 'cash',
        accountId: transfer ? c.accountId : undefined,
        at: employee.at,
        eventId: command.id,
      });
      if (!transfer) proposal.expected.cash += order.total;
      proposal.status = 'pending';
    } else if (c.kind === 'sale_change') {
      const order = state.orders.find(
        (o) => o.shiftId === shift.id && o.status === 'paid' && o.lines.some((l) => l.id === c.lineId),
      );
      const line = order?.lines.find((l) => l.id === c.lineId);
      assert(order && line, 'Línea de venta no disponible.');
      const size = state.sizes.find((s) => s.id === (c.sizeId || line.sizeId) && s.active);
      const ids =
        Array.isArray(c.flavorIds) && c.flavorIds.length
          ? c.flavorIds
          : c.flavorId
            ? [c.flavorId]
            : (line.flavorIds ?? [line.flavorId]);
      assert(
        ids.length <= 4 && new Set(ids).size === ids.length,
        'Selecciona hasta cuatro sabores distintos.',
      );
      const flavors = state.flavors.filter((f) => ids.includes(f.id) && f.active);
      assert(size && flavors.length, 'Selecciona tamaño y sabor válidos.');
      assert(flavors.length === ids.length, 'Hay sabores que ya no están activos.');
      const alcohol = flavors.some((f) => f.alcohol);
      const price = alcohol ? size.alcoholPrice : size.plainPrice;
      assert(price !== null, 'Precio no configurado.');
      assert(
        !line.discount || c.unitPrice !== undefined,
        'Confirma el valor unitario correcto de la venta con promoción.',
      );
      const unitPrice =
        c.unitPrice === undefined || c.unitPrice === ''
          ? price
          : money(c.unitPrice, 'Precio unitario corregido', true);
      proposal.before.orders.push(structuredClone(order));
      const old = structuredClone(line);
      const oldSize = state.sizes.find((s) => s.id === old.sizeId)!;
      const oldRecipe = old.recipe ?? { ounces: oldSize.ounces, cups: oldSize.cups, beers: oldSize.beers };
      const reverse = (article: string, n: number, tag: string) =>
        v4Move(ctx, article, n, 'closing_product_change', order.id, tag + ':' + line.id);
      reverse(
        oldRecipe.cups ? 'cup:' + old.sizeId : 'nevera',
        old.delivered * (oldRecipe.cups || 1),
        'old-cup',
      );
      for (const portion of liquidPortions(old, old.delivered * oldRecipe.ounces))
        reverse('liquid:' + portion.flavorId, portion.ounces, 'old-liquid');
      if (hasAlcohol(old, state.flavors)) reverse('coronita', old.delivered * oldRecipe.beers, 'old-beer');
      line.sizeId = size.id;
      line.flavorId = flavors[0].id;
      line.flavorIds = flavors.map((f) => f.id);
      line.recipe = { ounces: size.ounces, cups: size.cups, beers: size.beers };
      line.candyRecipe = structuredClone(employee.candyRecipes?.[size.id] ?? candyRecipe(state, size.id));
      line.unitPrice = unitPrice;
      line.listPrice = price;
      line.discount = Math.max(0, price - unitPrice);
      reverse(size.cups ? 'cup:' + size.id : 'nevera', -line.delivered * (size.cups || 1), 'new-cup');
      for (const portion of liquidPortions(line, line.delivered * size.ounces))
        reverse('liquid:' + portion.flavorId, -portion.ounces, 'new-liquid');
      if (alcohol) reverse('coronita', -line.delivered * size.beers, 'new-beer');
      const delta = (unitPrice - old.unitPrice) * line.quantity;
      order.total += delta;
      order.version++;
      const original = currentPayments(state.payments.filter((p) => p.orderId === order.id)).find(
        (p) => p.amount > 0,
      );
      const method = c.method ?? original?.method ?? 'cash',
        accountId = c.accountId ?? original?.accountId;
      assert(
        method === 'cash' ||
          (method === 'transfer' && state.locations.some((l) => l.id === accountId && l.active)),
        'Cuenta inválida.',
      );
      assert(
        method !== 'transfer' || delta <= 0 || c.verified === true,
        'Verifica el ingreso de la transferencia.',
      );
      if (delta)
        state.payments.push({
          id: eventId(command, 'product-price:' + index),
          orderId: order.id,
          shiftId: shift.id,
          cashierId: actor.id,
          amount: delta,
          type: delta < 0 ? 'refund' : 'cash',
          method,
          accountId: method === 'transfer' ? accountId : undefined,
          at: employee.at,
          eventId: command.id,
        });
      if (method === 'cash') proposal.expected.cash += delta;
      proposal.status = 'pending';
    } else if (c.kind === 'sale_void' || c.kind === 'payment') {
      const order = state.orders.find(
        (o) => o.id === c.orderId && o.shiftId === shift.id && o.status === 'paid',
      );
      assert(order, 'Venta no disponible.');
      proposal.before.orders.push(structuredClone(order));
      const payments = state.payments.filter((x) => x.orderId === order.id);
      if (c.kind === 'sale_void') {
        order.status = 'voided';
        order.voidInventoryRestoredAt = at;
        order.resolvedAt = at;
        for (const item of state.stock.filter(
          (m) => m.referenceId === order.id && m.quantity < 0 && m.reason !== 'candy_sale',
        ))
          v4Move(ctx, item.article, -item.quantity, 'closing_void', id, item.id);
        for (const payment of payments) {
          state.payments.push({
            ...payment,
            id: eventId(command, 'void:' + payment.id),
            amount: -payment.amount,
            type: 'refund',
            at: employee.at,
            eventId: command.id,
            reversesId: payment.id,
          });
          if ((payment.method ?? 'cash') === 'cash') proposal.expected.cash -= payment.amount;
        }
        proposal.status = 'pending';
      } else {
        assert(c.method === 'cash' || c.method === 'transfer', 'Medio inválido.');
        assert(
          c.method === 'cash' ||
            state.locations.some((l) => l.id === c.accountId && l.active && l.type === 'bank'),
          'Cuenta desconocida.',
        );
        assert(c.method !== 'transfer' || c.verified === true, 'Verifica el ingreso de la transferencia.');
        // Los pagos guardados no se modifican: se compensa el pago vigente y se registra el corregido,
        // igual que la corrección de medio de pago del mostrador.
        for (const payment of currentPayments(payments)) {
          const accountId = c.method === 'transfer' ? c.accountId : undefined;
          if (paymentMethod(payment) === c.method && payment.accountId === accountId) continue;
          const oldCash = paymentMethod(payment) === 'cash';
          proposal.before.payments.push(structuredClone(payment));
          state.payments.push({
            ...payment,
            id: eventId(command, 'method-reversal:' + payment.id),
            amount: -payment.amount,
            type: 'refund',
            reversesId: payment.id,
            correctsId: undefined,
            eventId: command.id,
          });
          state.payments.push({
            ...payment,
            id: eventId(command, 'method-correction:' + payment.id),
            method: c.method,
            accountId,
            reference: undefined,
            reversesId: undefined,
            correctsId: payment.id,
            eventId: command.id,
          });
          proposal.expected.cash +=
            (c.method === 'cash' ? payment.amount : 0) - (oldCash ? payment.amount : 0);
        }
        // Hueco 1: cambiar el medio de pago cambia el efectivo esperado; lo aprueba otro admin,
        // como las demás correcciones del cierre.
        proposal.status = 'pending';
      }
      order.version++;
    } else assert(c.kind === 'note', 'Corrección desconocida.');
  }
}

export function resolveClosing(ctx: V4Context) {
  const { state, command, actor, at } = ctx,
    p = command.payload as Record<string, any>;
  const shift = state.shifts.find((s) => s.id === p.shiftId),
    proposal = shift?.v4Reviews?.at(-1);
  assert(
    shift && proposal?.status === 'pending' && proposal.id === p.proposalId,
    'La propuesta de cierre cambió. Abre la revisión vigente.',
    'CLOSING_CHANGED',
  );
  assert(proposal.by !== actor.id, 'Otro administrador debe resolver tu propuesta.', 'FORBIDDEN');
  assert(shiftOperatorId(shift) !== actor.id, 'No puedes confirmar tu propio cierre.', 'FORBIDDEN');
  if (p.approve === true) {
    assert(
      !!proposal.posterior === (shift.closingReview?.status === 'approved'),
      'Cambió el estado del cierre. Abre la revisión vigente.',
      'CLOSING_CHANGED',
    );
    if (!proposal.posterior)
      assert(
        pendingCashExpenses(state, shift.id).length === 0,
        'Resuelve los gastos en efectivo pendientes antes de aprobar el cierre.',
      );
  }
  proposal.reviewedBy = actor.id;
  proposal.reviewedAt = at;
  proposal.reviewNotes = v4Note(p.notes);
  if (proposal.turnCorrection) {
    assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
    if (p.approve) approveTurnCorrection(ctx, shift, proposal);
    else {
      proposal.status = 'rejected';
      v4Notify(ctx, 'cierre_resuelto', 'Corrección de turno rechazada', shift.id);
    }
    return;
  }
  if (proposal.stagedCommand) {
    assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
    if (!p.approve) {
      proposal.status = 'rejected';
      shift.closingReview = { status: 'pending', notes: 'Por corregir · ' + proposal.reviewNotes };
      v4Notify(ctx, 'cierre_resuelto', 'Propuesta rechazada · por corregir', shift.id);
      return;
    }
    const proposerId = proposal.by;
    const execution = {
      ...command,
      type: 'v4' as const,
      configVersion: proposal.stagedCommand.configVersion,
      shiftId: proposal.stagedCommand.shiftId,
      payload: structuredClone(proposal.stagedCommand.payload),
    };
    const beforeExecution = structuredClone(state);
    const proposer = {
      ...actor,
      id: proposerId,
      name: actor.id === proposerId ? actor.name : 'Administrador proponente',
    };
    const result = closingProposal({ ...ctx, actor: proposer, command: execution, approvedClosing: true });
    finishV4(beforeExecution, state, execution, proposer, at);
    const applied = shift.v4Reviews?.at(-1);
    assert(applied, 'La propuesta aprobada no quedó registrada.');
    applied.by = proposerId;
    applied.reviewedBy = actor.id;
    applied.reviewedAt = at;
    applied.status = 'approved';
    shift.closingReview = {
      ...shift.closingReview,
      status: 'approved',
      by: actor.id,
      at,
      notes: proposal.reviewNotes,
    };
    return result;
  }
  if (proposal.posterior) {
    assert(typeof p.approve === 'boolean', 'Selecciona aprobar o rechazar.');
    proposal.status = p.approve ? 'approved' : 'rejected';
    if (p.approve) {
      const affected = new Set(Object.keys(proposal.findings ?? {}).filter((key) => key !== 'cash'));
      for (const [article, delta] of Object.entries(proposal.findings ?? {}))
        for (const id of Object.keys(servedCupLoss(state, proposal.count, article, -delta)?.components ?? {}))
          affected.add(id);
      for (const item of proposal.corrections) {
        const article = String(item.article);
        affected.add(article);
        if (article.startsWith('package:')) affected.add('cup:' + article.slice(8));
      }
      assertOpeningReviewed(state, shift, affected);
      const hints = closingCupPackageHints(state, shift, proposal.count, proposal.id);
      for (const article of new Set(proposal.corrections.map((item) => item.article))) {
        const hint = hints.find((item) => 'package:' + item.sizeId === article);
        const requested = proposal.corrections.filter((item) => item.article === article).length;
        assert(hint && requested <= hint.packages, 'La pista de paquetes ya no coincide con el conteo.');
      }
      for (const [index, correction] of proposal.corrections.entries()) {
        const size = state.sizes.find((item) => correction.article === 'package:' + item.id);
        assert(correction.kind === 'opening_add' && size && shift.closedAt, 'Apertura de paquete inválida.');
        const id = eventId(command, 'posterior-package:' + index);
        const units = state.settings[0].cupPackageUnits;
        state.packages.push({
          id,
          sizeId: size.id,
          units,
          by: proposal.by,
          openedAt: shift.closedAt,
          recordedAt: at,
          shiftId: shift.id,
        });
        proposal.openingIds.push(id);
        resolvePackageLoss(state, shift.id, `package:${size.id}`, 1, id, actor.id, at);
        for (const [article, amount] of [
          [`package:${size.id}`, -1],
          [`cup:${size.id}`, units],
        ] as const) {
          const counted =
            (shift.v4EmployeeAdjusted && Object.hasOwn(proposal.count.items, article)) ||
            inventoryCountedAfter(state, article, shift.closedAt!);
          if (!counted) v4Move(ctx, article, amount, 'closing_opening', id);
        }
      }
    }
    if (p.approve)
      for (const [article, delta] of Object.entries(proposal.findings ?? {})) {
        if (delta < 0) {
          const cutoff = shift.closedAt ?? proposal.count.cutoffAt ?? proposal.count.at;
          const loss = servedCupLoss(state, proposal.count, article, -delta, cutoff);
          const deductedComponents = unmeasuredServedComponents(
            state,
            proposal.count,
            loss?.components ?? {},
            cutoff,
          );
          for (const [id, amount] of Object.entries(deductedComponents))
            v4Move(ctx, id, -amount, 'merma_served', proposal.id, article);
          const cost = loss?.unitCost ?? (article === 'cash' ? 1 : componentCost(state, article, cutoff));
          addMerma(ctx, {
            type: article === 'cash' ? 'Efectivo' : 'Cierre',
            article,
            quantity: -delta,
            unitCost: cost ?? 0,
            costMissing: loss?.costMissing ?? cost === null,
            saleValue: article === 'cash' ? 1 : (loss?.saleValue ?? 0),
            saleBasis: loss?.saleBasis,
            accountingAt: cutoff,
            shiftId: shift.id,
            sourceId: proposal.id,
            posterior: true,
            ...(loss && {
              components: loss.components,
              deductedComponents,
              costBreakdown: loss.costBreakdown,
            }),
          });
        }
        const target = state.requests.find(
          (r) =>
            r.id === proposal.reconcileTo?.[article] && r.merma?.article === article && !r.merma.superseded,
        );
        assert(
          !proposal.reconcileTo?.[article] ||
            (delta > 0 && target?.merma && ['open', 'partial'].includes(target.merma.state)),
          'La merma seleccionada debe estar pendiente y corresponder al sobrante.',
        );
        if (delta > 0 && target?.merma) {
          const loss = target.merma,
            remaining = Math.max(0, loss.quantity - loss.recoveries.reduce((n, r) => n + r.quantity, 0));
          loss.recoveries.push({
            id: eventId(command, 'posterior-surplus:' + article),
            by: actor.id,
            at,
            kind: 'surplus',
            quantity: Math.min(delta, remaining),
            amount: Math.min(delta, remaining) * loss.unitCost,
            notes: proposal.notes,
            from: proposal.id,
          });
          loss.state = delta >= remaining ? 'reconciled' : 'partial';
        }
        const packageResidual =
          article.startsWith('cup:') &&
          proposal.corrections.some(
            (row) => row.kind === 'opening_add' && row.article === article.replace('cup:', 'package:'),
          );
        if (
          (proposal.adjustToday || (packageResidual && !shift.v4EmployeeAdjusted)) &&
          article !== 'cash' &&
          !inventoryCountedAfter(state, article, shift.closedAt ?? proposal.count.at)
        )
          v4Move(ctx, article, delta, 'posterior_review', proposal.id);
      }
    v4Notify(
      ctx,
      'cierre_resuelto',
      p.approve ? 'Revisión posterior aprobada' : 'Revisión posterior rechazada',
      shift.id,
    );
    return;
  }
  if (p.approve === true) proposal.status = 'approved';
  else {
    assert(p.approve === false, 'Selecciona aprobar o rechazar.');
    proposal.status = 'rejected';
    if (proposal.appliedEmployeeCount) shift.v4EmployeeAdjusted = false;
    for (const item of state.stock.filter((m) => m.eventId === proposal.commandId))
      v4Move(ctx, item.article, -item.quantity, 'closing_rejected', proposal.id, item.id);
    for (const opening of [...state.bags, ...state.packages].filter((o) =>
      proposal.openingIds.includes(o.id),
    ))
      opening.voidedAt = at;
    for (const previous of proposal.before.packages)
      state.packages[state.packages.findIndex((o) => o.id === previous.id)] = previous;
    for (const previous of proposal.before.bags)
      state.bags[state.bags.findIndex((o) => o.id === previous.id)] = previous;
    for (const order of state.orders.filter((o) => proposal.orderIds.includes(o.id)))
      order.status = 'cancelled';
    for (const old of proposal.before.orders) {
      const index = state.orders.findIndex((o) => o.id === old.id);
      state.orders[index] = { ...old, version: state.orders[index].version + 1 };
    }
    for (const payment of state.payments.filter((x) => proposal.paymentIds.includes(x.id)))
      state.payments.push({
        ...payment,
        id: eventId(command, 'reject:' + payment.id),
        amount: -payment.amount,
        at,
        eventId: command.id,
        reversesId: payment.id,
        type: payment.amount > 0 ? 'refund' : 'cash',
      });
    for (const old of proposal.before.payments)
      state.payments[state.payments.findIndex((x) => x.id === old.id)] = old;
    for (const request of state.requests.filter((r) => r.merma?.sourceId === proposal.id))
      request.merma!.superseded = true;
    shift.closingReview = { status: 'pending', notes: 'Por corregir · ' + proposal.reviewNotes };
  }
  v4Notify(
    ctx,
    'cierre_resuelto',
    p.approve ? 'Propuesta de cierre aprobada' : 'Propuesta rechazada · por corregir',
    shift.id,
  );
}

export function postClosingReview(ctx: V4Context) {
  const { state, actor, command, at } = ctx,
    p = command.payload as Record<string, any>;
  if (p.turnCorrection === true) return stageTurnCorrection(ctx);
  const shift = state.shifts.find(
    (s) => s.id === p.shiftId && s.status === 'closed' && s.closingReview?.status === 'approved',
  );
  assert(
    shift && shiftOperatorId(shift) !== actor.id,
    'Otro administrador debe revisar el turno.',
    'FORBIDDEN',
  );
  assert(shift.v4Reviews?.at(-1)?.status !== 'pending', 'Resuelve primero la propuesta pendiente.');
  const original = state.counts.find((c) => c.id === shift.closingCountId);
  assert(original, 'Conteo original no disponible.');
  const notes = v4Note(p.notes),
    evidenceNotes = p.evidenceNotes ? v4Note(p.evidenceNotes) : undefined;
  assert(
    evidenceNotes || state.attachments.some((a) => a.id === p.evidenceId),
    'Adjunta la prueba o describe lo observado en cámaras.',
  );
  const findings = Object.fromEntries(
    Object.entries(p.findings ?? {}).map(([id, value]) => {
      assert(id === 'cash' || articles(state).some((a) => a.id === id), 'Artículo desconocido.');
      assert(
        typeof value === 'number' && Number.isFinite(value) && value !== 0 && Math.abs(value) <= 1000000000,
        'Diferencia inválida.',
      );
      return [id, value as number];
    }),
  );
  const hints = closingCupPackageHints(state, shift, purchaseAdjustedCount(state, original));
  assert(
    p.packageHintIds === undefined ||
      (Array.isArray(p.packageHintIds) &&
        new Set(p.packageHintIds).size === p.packageHintIds.length &&
        p.packageHintIds.every((id: unknown) => hints.some((hint) => hint.sizeId === id))),
    'La pista de paquetes ya no coincide con el conteo.',
  );
  const selectedHints = hints.filter((hint) => p.packageHintIds?.includes(hint.sizeId));
  const corrections = selectedHints.flatMap((hint) =>
    packageHintCorrections(hint, shift.closedAt ?? original.at),
  );
  for (const hint of selectedHints) {
    const article = 'cup:' + hint.sizeId;
    if (hint.residualCups < 0 && findings[article] === undefined) {
      const residual = coverTurnShortage(state, shift.id, article, -hint.residualCups).uncovered;
      if (residual) findings[article] = -residual;
    }
  }
  assert(Object.keys(findings).length > 0 || corrections.length > 0, 'Registra al menos un hallazgo.');
  const id = eventId(command, 'posterior-review');
  (shift.v4Reviews ??= []).push({
    id,
    commandId: command.id,
    version: shift.v4Reviews.length + 1,
    by: actor.id,
    at,
    notes,
    status: 'pending',
    posterior: true,
    findings,
    adjustToday: p.adjustToday === true,
    evidenceId: p.evidenceId,
    evidenceNotes,
    reconcileTo: p.reconcileTo ?? {},
    corrections,
    openingIds: [],
    stockIds: [],
    orderIds: [],
    paymentIds: [],
    before: { orders: [], payments: [], stock: [], packages: [], bags: [] },
    count: structuredClone(original),
    employeeCountId: original.id,
    expected: { cash: original.expectedCash ?? 0, items: original.expectedItems ?? {} },
    adjust: false,
  });
  v4Notify(ctx, 'cierre', 'Revisión posterior del turno pendiente de otro administrador', shift.id);
  return { referenceId: id, message: 'Revisión posterior enviada a otro administrador.' };
}
