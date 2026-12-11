import { rehearsalShift } from './closing-archive.ts';
import { usesCupPackages } from './engine.ts';
import { purchaseAdjustedCount } from './expense-correction.ts';
import { approvedGlobalAuditReview, globalAuditReviewedCount } from './global-audit-review.ts';
import type { Count, Shift, State } from './types.ts';

export type CupPackageHint = {
  sizeId: string;
  sizeName: string;
  packages: number;
  residualCups: number;
  label: string;
};

export function cupPackageHints(
  state: State,
  count: Count,
  earlier?: Count,
  closedShift?: Shift,
): CupPackageHint[] {
  const { cupPackageUnits: units, v5 } = state.settings[0];
  const margin = v5?.cupPackageHintMargin ?? 3;
  return state.sizes.filter(usesCupPackages).flatMap((size) => {
    const cup = 'cup:' + size.id;
    const pack = 'package:' + size.id;
    const pending = (source: Count | undefined) =>
      state.packages.filter((opening) => {
        if (!source || !closedShift?.closedAt || opening.voidedAt || opening.sizeId !== size.id) return false;
        if (opening.shiftId !== closedShift.id) return false;
        const recordedAt =
          opening.recordedAt ??
          state.stock.find((move) => move.referenceId === opening.id && move.reason === 'closing_opening')
            ?.at;
        return recordedAt === undefined
          ? opening.openedAt === closedShift.closedAt
          : recordedAt >= closedShift.closedAt && recordedAt >= (source.receivedAt ?? source.at);
      }).length;
    const exact = [count, earlier].find((source) => {
      const packages = -(source?.differences?.[pack] ?? 0);
      const cups = source?.differences?.[cup] ?? 0;
      return (
        Number.isInteger(packages) &&
        packages > 0 &&
        packages <= 100 &&
        cups > 0 &&
        Math.abs(cups - packages * units) <= margin
      );
    });
    const expected = count.expectedItems?.[cup] ?? 0;
    if (!exact && expected >= 0) return [];
    const suggested = exact ? -exact.differences![pack] : Math.min(100, Math.ceil(-expected / units));
    const recorded = pending(exact ?? count);
    const packages = suggested - recorded;
    if (packages <= 0) return [];
    const residualCups = (count.differences?.[cup] ?? 0) - suggested * units;
    const residual =
      residualCups < 0
        ? ` Queda un faltante de ${-residualCups} ${residualCups === -1 ? 'vaso' : 'vasos'}.`
        : residualCups > 0
          ? ` Queda un sobrante de ${residualCups} ${residualCups === 1 ? 'vaso' : 'vasos'}.`
          : '';
    const label = exact
      ? `${packages === 1 ? 'Falta 1 paquete' : `Faltan ${packages} paquetes`} de ${size.name} y sobran ${exact.differences![cup] - recorded * units} vasos. ¿Paquete abierto sin registrar?${residual}`
      : `La app esperaba ${expected} vasos sueltos de ${size.name}, y eso es imposible. ¿Paquete abierto sin registrar?`;
    return [{ sizeId: size.id, sizeName: size.name, packages, residualCups, label }];
  });
}

export function packageHintCorrections(hint: CupPackageHint, at: string) {
  return Array.from({ length: hint.packages }, () => ({
    kind: 'opening_add',
    packageHint: true,
    article: 'package:' + hint.sizeId,
    at,
    notes: 'Paquete abierto sin registrar',
  }));
}

export function closingCupPackageHints(state: State, shift: Shift, count: Count, reviewingId?: string) {
  const first = state.counts.find((item) => item.id === shift.blindClosing?.countIds?.[0]);
  return cupPackageHints(
    state,
    purchaseAdjustedCount(state, count),
    first && purchaseAdjustedCount(state, first),
    shift,
  ).filter(
    (hint) =>
      !shift.v4Reviews?.some(
        (review) =>
          review.status === 'pending' &&
          review.id !== reviewingId &&
          review.corrections.some(
            (item) => item.kind === 'opening_add' && item.article === 'package:' + hint.sizeId,
          ),
      ),
  );
}

export function openingReviewCount(state: State, shift: Shift): Count | undefined {
  const ids = [
    shift.openingCountId ?? shift.blindOpening?.countIds?.at(-1),
    ...(shift.blindOpening?.auditCountIds ?? []),
  ];
  const counts = ids.flatMap((id) => {
    const count = state.counts.find((item) => item.id === id);
    return count
      ? [
          globalAuditReviewedCount(
            count,
            count.global ? approvedGlobalAuditReview(state.requests, count.id) : undefined,
          ),
        ]
      : [];
  });
  const latest = counts.at(-1);
  if (!latest || counts.length === 1) return latest;
  if (
    latest.auditId &&
    !latest.auditScope &&
    latest.cutoffAt &&
    shift.openingAuthorization &&
    (latest.requestedAt ?? '') >= shift.openingAuthorization.at
  )
    return latest;
  const cash = counts.findLast((count) => count.cash !== undefined);
  return {
    ...latest,
    cash: cash?.cash,
    expectedCash: cash?.expectedCash,
    difference: cash?.difference,
    items: Object.assign({}, ...counts.map((count) => count.items)),
    differences: Object.assign({}, ...counts.map((count) => count.differences)),
    itemLabels: Object.assign({}, ...counts.map((count) => count.itemLabels)),
    expectedItems: Object.assign({}, ...counts.map((count) => count.expectedItems)),
  };
}

export function openingCupPackageHints(state: State, shift: Shift, count = openingReviewCount(state, shift)) {
  const previous = previousShiftForOpening(state, shift);
  if (!count || !previous) return [];
  const first = state.counts.find((item) => item.id === shift.blindOpening?.countIds?.[0]);
  return cupPackageHints(
    state,
    purchaseAdjustedCount(state, count),
    first && purchaseAdjustedCount(state, first),
    previous,
  );
}

export function openingCountWithPackages(state: State, shift: Shift, count: Count): Count {
  count = purchaseAdjustedCount(state, count);
  const previous = previousShiftForOpening(state, shift);
  if (!previous) return count;
  const included = new Set(count.stockEventIds);
  const expectedItems = { ...count.expectedItems };
  const differences = { ...count.differences };
  const references = new Set([
    ...state.packages.filter((item) => item.shiftId === previous.id && !item.voidedAt).map((item) => item.id),
    ...(previous.v4Reviews ?? []).filter((item) => item.status === 'approved').map((item) => item.id),
  ]);
  for (const row of state.stock) {
    if (
      !references.has(row.referenceId) ||
      row.reason !== 'closing_opening' ||
      included.has(row.eventId) ||
      row.at < (count.receivedAt ?? count.at) ||
      !Object.hasOwn(count.items, row.article) ||
      !/^(package|cup):/.test(row.article)
    )
      continue;
    expectedItems[row.article] = (expectedItems[row.article] ?? 0) + row.quantity;
    differences[row.article] = count.items[row.article] - expectedItems[row.article];
  }
  return { ...count, expectedItems, differences };
}

export function previousShiftForOpening(state: State, shift: Shift) {
  return state.shifts
    .filter(
      (item) =>
        item.id !== shift.id &&
        item.closedAt &&
        item.closedAt <= shift.requestedAt &&
        !item.closingArchive &&
        !rehearsalShift(state, item),
    )
    .sort((a, b) => b.closedAt!.localeCompare(a.closedAt!))[0];
}

export function closingHints(state: State, shiftId: string, count: Count) {
  const result: { label: string; correction: Record<string, unknown> }[] = [];
  const orders = state.orders.filter((o) => o.shiftId === shiftId && o.status === 'paid');
  for (const size of state.sizes.filter((s) => s.active && s.cups)) {
    const delta = count.differences?.['cup:' + size.id] ?? 0;
    if (delta === -1 && size.plainPrice === count.difference && size.plainPrice !== size.alcoholPrice)
      result.push({
        label: 'Sobra el precio de un ' + size.name + ' sin licor y falta el vaso. ¿Venta sin registrar?',
        correction: {
          kind: 'sale_add',
          sizeId: size.id,
          alcohol: false,
          flavorId: 'bomba',
          method: 'cash',
          notes: 'Venta sin registrar detectada en la revisión',
        },
      });
    for (const order of orders.filter(
      (o) => o.lines.length === 1 && o.lines[0].quantity === 1 && o.lines[0].sizeId === size.id,
    )) {
      if (delta === 1 && count.difference === -order.total)
        result.push({
          label: 'Sobra un vaso y falta el valor del pedido #' + order.number + '. ¿Venta registrada de más?',
          correction: {
            kind: 'sale_void',
            orderId: order.id,
            notes: 'Venta de más detectada en la revisión',
          },
        });
      if (delta !== 1 || order.lines[0].discount) continue;
      for (const target of state.sizes.filter(
        (s) => s.active && s.cups && count.differences?.['cup:' + s.id] === -1,
      )) {
        const flavor = state.flavors.find((f) => f.id === order.lines[0].flavorId),
          price = flavor?.alcohol ? target.alcoholPrice : target.plainPrice;
        if (price !== null && price - order.lines[0].unitPrice === count.difference)
          result.push({
            label:
              'Falta un ' +
              target.name +
              ' y sobra un ' +
              size.name +
              ' en el pedido #' +
              order.number +
              '. ¿Tamaño mal digitado?',
            correction: {
              kind: 'sale_change',
              lineId: order.lines[0].id,
              sizeId: target.id,
              method: 'cash',
              notes: 'Tamaño equivocado detectado en la revisión',
            },
          });
      }
    }
  }
  for (const [key, delta] of Object.entries(count.paymentDifferences ?? {})) {
    if (!key.startsWith('transfer:') || !delta || delta !== -(count.difference ?? 0)) continue;
    for (const order of orders.filter((o) => o.total === Math.abs(delta))) {
      const method = delta > 0 ? 'transfer' : 'cash';
      if (
        !state.payments.some((p) => p.orderId === order.id && p.amount > 0 && (p.method ?? 'cash') !== method)
      )
        continue;
      result.push({
        label:
          'El efectivo y la cuenta difieren por el valor del pedido #' +
          order.number +
          '. ¿Medio de pago equivocado?',
        correction: {
          kind: 'payment',
          orderId: order.id,
          method,
          accountId: key.slice(9),
          notes: 'Cruce de medio de pago detectado en la revisión',
        },
      });
    }
  }
  return result.slice(0, 12);
}
