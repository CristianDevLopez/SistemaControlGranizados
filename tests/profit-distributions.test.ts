import { expect, test } from 'vitest';
import { applyCommand, cashExpected, locationBalance, redactState } from '../src/domain/engine.ts';
import {
  canClaimProfit,
  isProfitLine,
  previousProfitPeriod,
  profitAmount,
  profitSettlements,
  profitReversalNeedsDestination,
} from '../src/domain/profit-distributions.ts';
import { adminRequests } from '../src/domain/requests.ts';
import { reviewInbox } from '../src/domain/review-inbox.ts';
import type { Actor, Command, State } from '../src/domain/types.ts';
import { createGateway } from '../src/server/gateway.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, fixture, ids, NOW, other } from './support/fixture.ts';

const gallo = { ...admin, name: 'Gallo' };
const daniel = { ...other, name: 'Daniel' };
const jhoan = { ...other, id: ids.third, name: 'Jhoan' };
const access = { profiles: [gallo, daniel, jhoan, cashier], devices: [] };
const period = '2026-11';
const requestedAt = '2026-12-04T17:00:00.000Z';
const deliveredAt = '2026-12-05T19:00:00.000Z';
const lines = [gallo, daniel, jhoan].map(({ id: recipientId }) => ({ recipientId, amount: 800000 }));
const proposal = { action: 'request', period, from: ids.location, lines };

function distribution(
  state: State,
  payload: Record<string, unknown>,
  actor: Actor = gallo,
  at = requestedAt,
) {
  return applyCommand(
    state,
    cmd('profit_distribution', payload, actor, { at: requestedAt }),
    actor,
    at,
    access,
  );
}

function initial() {
  const state = fixture();
  state.locations[0].name = 'Gallo banco';
  state.locations[0].openingBalance = 2500000;
  state.attachments[0] = { ...state.attachments[0], by: gallo.id, status: 'uploaded' };
  return state;
}

function twice(state: State, requestId: string) {
  const approve = { action: 'approve', requestId };
  const first = distribution(state, approve, daniel).state;
  return distribution(first, approve).state;
}

test('valida período, origen, socios activos únicos y saldo sin crear movimientos', () => {
  const state = initial();
  for (const values of [
    { period: '' },
    { period: '2026-13' },
    { from: '' },
    { lines: [] },
    { lines: [{ recipientId: cashier.id, amount: 100 }] },
    { lines: [lines[0], lines[0]] },
    { lines: [{ recipientId: gallo.id, amount: 2500001 }] },
    { lines: [{ recipientId: gallo.id, amount: 0 }] },
  ])
    expect(() => distribution(state, { ...proposal, ...values })).toThrow();
  expect(state.transfers).toEqual([]);
  expect(previousProfitPeriod('2027-01-01T04:59:00.000Z')).toBe('2026-11');
  expect(previousProfitPeriod('2027-01-01T05:00:00.000Z')).toBe('2026-12');
});

test('asigna la entrega al custodio y un reclamo al tercer administrador', () => {
  const requested = distribution(initial(), proposal, daniel);
  const requestId = requested.result.referenceId!;
  const approved = twice(requested.state, requestId);
  const sh = approved.transfers.filter(isProfitLine).find((line) => line.recipientId === daniel.id)!;
  const inbox = (state: State, actor: Actor) =>
    reviewInbox(state, actor, access.profiles, adminRequests(state));
  expect(inbox(approved, gallo).actionable.find((task) => task.key === sh.id)?.effect).toBe(
    'Registrar la entrega desde Gallo banco',
  );
  expect(inbox(approved, daniel).waiting.find((task) => task.key === sh.id)?.assignees).toEqual([gallo.id]);
  const delivered = distribution(
    approved,
    { action: 'deliver', transferId: sh.id },
    gallo,
    deliveredAt,
  ).state;
  expect(delivered.transfers.find((line) => line.id === sh.id)?.status).toBe('confirmed');
  expect(inbox(delivered, daniel).actionable.some((task) => task.key === sh.id)).toBe(false);
  const disputed = distribution(
    delivered,
    { action: 'claim', transferId: sh.id, note: 'No veo el abono' },
    daniel,
    deliveredAt,
  ).state;
  expect(inbox(disputed, jhoan).actionable.find((task) => task.key === sh.id)?.effect).toBe(
    'Resolver el reclamo',
  );
  for (const person of [gallo, daniel])
    expect(() =>
      distribution(
        disputed,
        { action: 'resolve_claim', transferId: sh.id, cancelled: false, note: 'Revisado' },
        person,
        deliveredAt,
      ),
    ).toThrow(/otro administrador/i);
  const settled = distribution(
    disputed,
    { action: 'resolve_claim', transferId: sh.id, cancelled: false, note: 'Verifiqué la entrega' },
    jhoan,
    deliveredAt,
  ).state;
  expect(inbox(settled, daniel).actionable.some((task) => task.key === sh.id)).toBe(false);
});

test('reparte noviembre desde Gallo banco con dos admins, comprobante y débito por entrega', () => {
  const original = initial();
  const request = distribution(original, proposal, daniel);
  let state = request.state;
  const requestId = request.result.referenceId!;
  const shares = state.transfers.filter(isProfitLine);
  const galloShare = shares[0].id;
  const deliver = { action: 'deliver', transferId: galloShare, evidenceId: ids.photo };
  expect(shares.map(({ from, to, by }) => ({ from, to, by }))).toEqual(
    Array(3).fill({ from: ids.location, to: 'partner', by: daniel.id }),
  );
  expect(state.notifications[0].text).toMatch(
    /^Reparto de utilidades por aprobar: Noviembre 2026 · \$\s*2\.400\.000\.$/,
  );
  expect(locationBalance(state, ids.location)).toBe(2500000);
  state = distribution(state, { action: 'approve', requestId }, daniel).state;
  expect(() => distribution(state, { action: 'approve', requestId }, daniel)).toThrow(/Ya aprobaste/);
  expect(() => distribution(state, deliver, gallo, deliveredAt)).toThrow(/dos aprobaciones/);
  state = distribution(state, { action: 'approve', requestId }, gallo).state;
  expect(() => distribution(state, deliver, daniel, deliveredAt)).toThrow(/custodio/);
  const optional = distribution(
    state,
    { ...deliver, evidenceId: undefined, note: 'Entrega sin foto' },
    gallo,
    deliveredAt,
  ).state;
  expect(optional.transfers[0].evidenceId).toBeUndefined();
  expect(optional.transfers[0].profitShare?.deliveryNote).toBe('Entrega sin foto');
  expect(locationBalance(optional, ids.location)).toBe(1700000);
  expect(() =>
    distribution(
      { ...state, attachments: state.attachments.map((photo) => ({ ...photo, status: 'pending' })) },
      deliver,
      gallo,
      deliveredAt,
    ),
  ).toThrow(/Sube el comprobante/);
  const command = cmd('profit_distribution', deliver, gallo, { at: requestedAt });
  const execution = applyCommand(state, command, gallo, deliveredAt, access);
  state = applyCommand(execution.state, command, gallo, deliveredAt, access).state;
  expect(state.transfers[0]).toMatchObject({
    by: daniel.id,
    executedBy: gallo.id,
    executedAt: deliveredAt,
    evidenceId: ids.photo,
    confirmedAt: deliveredAt,
    confirmedBy: gallo.id,
    status: 'confirmed',
    profitShare: {
      period,
      approvals: [
        { at: requestedAt, by: daniel.id },
        { at: requestedAt, by: gallo.id },
      ],
    },
  });
  expect(locationBalance(state, ids.location)).toBe(1700000);
  for (const share of shares.slice(1))
    state = distribution(state, { ...deliver, transferId: share.id }, gallo, deliveredAt).state;
  expect(locationBalance(state, ids.location)).toBe(100000);
  expect(locationBalance(state, ids.location, { before: '2026-12-01T05:00:00.000Z', month: period })).toBe(
    2500000,
  );
  expect(profitSettlements(state.transfers).reduce((sum, line) => sum + profitAmount(line), 0)).toBe(2400000);
  expect(state.expenses).toEqual(original.expenses);
  expect(state.goals).toEqual(original.goals);
  expect(state.payments).toEqual(original.payments);
  expect(() => distribution(state, { action: 'confirm', transferId: shares[1].id }, jhoan)).toThrow(
    /Solo el socio/,
  );
  for (const [index, person] of [
    [1, daniel],
    [2, jhoan],
  ] as const)
    state = distribution(
      state,
      { action: 'confirm', transferId: shares[index].id },
      person,
      '2026-12-06T13:00:00.000Z',
    ).state;
  expect(state.transfers.every(({ status }) => status === 'confirmed')).toBe(true);
  expect(locationBalance(state, ids.location)).toBe(100000);
});

test('anula solo pendientes, comprueba saldo vigente y corrige con una devolución vinculada', () => {
  const request = distribution(initial(), proposal);
  let state = twice(request.state, request.result.referenceId!);
  const first = state.transfers[0];
  const evidenceId = ids.photo;
  const execute = { action: 'deliver', transferId: first.id, evidenceId };
  expect(() =>
    distribution(
      { ...state, locations: state.locations.map((account) => ({ ...account, openingBalance: 10 })) },
      execute,
    ),
  ).toThrow(/saldo actual/);
  state = distribution(state, execute, gallo, deliveredAt).state;
  expect(() => distribution(state, { action: 'cancel', requestId: request.result.referenceId })).toThrow(
    /motivo/,
  );
  state = distribution(
    state,
    { action: 'cancel', requestId: request.result.referenceId, note: 'Reparto parcial' },
    daniel,
    deliveredAt,
  ).state;
  expect(
    state.transfers.slice(1).every((line) => line.cancellation?.by === daniel.id && !line.executedAt),
  ).toBe(true);
  const correction = distribution(state, {
    ...proposal,
    lines: [{ recipientId: gallo.id, amount: 100000 }],
    correctsId: first.id,
    returnsFunds: true,
    note: 'Devolución parcial',
  });
  state = twice(correction.state, correction.result.referenceId!);
  state = distribution(
    state,
    { action: 'deliver', transferId: state.transfers.at(-1)?.id, evidenceId },
    gallo,
    deliveredAt,
  ).state;
  expect(locationBalance(state, ids.location)).toBe(1800000);
  expect(state.transfers[0].amount).toBe(800000);
  expect(profitSettlements(state.transfers).map(profitAmount)).toEqual([800000, -100000]);
});

test('el encargado de caja solo ve y entrega partes aprobadas de su caja', () => {
  const state = initial();
  state.attachments[0].by = cashier.id;
  const drawer = 'cash:' + ids.shift;
  const request = distribution(state, {
    ...proposal,
    from: drawer,
    lines: [{ recipientId: gallo.id, amount: 15000 }],
  });
  expect(redactState(request.state, cashier).cashProfitShares).toEqual([]);
  const approved = twice(request.state, request.result.referenceId!);
  const transferId = approved.transfers[0].id;
  expect(redactState(approved, cashier).cashProfitShares).toEqual([
    { id: transferId, recipientId: gallo.id, period, amount: 15000 },
  ]);
  expect(() =>
    distribution(
      approved,
      { action: 'cancel', requestId: request.result.referenceId, note: 'No autorizado' },
      cashier,
    ),
  ).toThrow(/administrador/);
  const delivered = distribution(
    approved,
    { action: 'deliver', transferId, evidenceId: ids.photo },
    cashier,
    deliveredAt,
  );
  expect(cashExpected(delivered.state, ids.shift)).toBe(5000);
  expect(redactState(delivered.state, cashier).cashProfitShares).toEqual([]);
  expect(delivered.state.transfers[0].status).toBe('confirmed');
});

test('A-40 revierte $700.000 netos y conserva la caja cerrada', () => {
  const state = initial();
  const original = state.shifts[0];
  Object.assign(original, { status: 'closed', base: 800000, closedAt: deliveredAt, retained: 0 });
  const closedCash = { ...original };
  const active = {
    ...original,
    id: crypto.randomUUID(),
    status: 'open' as const,
    closedAt: undefined,
    base: 0,
  };
  state.shifts.push(active);
  const delivery = {
    id: crypto.randomUUID(),
    type: 'profit' as const,
    from: 'cash:' + original.id,
    to: 'partner',
    by: gallo.id,
    recipientId: daniel.id,
    amount: 800000,
    notes: 'Entrega ficticia',
    at: deliveredAt,
    status: 'confirmed' as const,
    votes: [],
    executedAt: deliveredAt,
    executedBy: cashier.id,
    executionShiftId: original.id,
    profitShare: { requestId: crypto.randomUUID(), period, approvals: [], claimFrom: deliveredAt },
  };
  const returned = {
    ...delivery,
    id: crypto.randomUUID(),
    amount: 100000,
    from: 'partner',
    to: ids.location,
    executionShiftId: undefined,
    profitShare: {
      ...delivery.profitShare,
      requestId: crypto.randomUUID(),
      correctsId: delivery.id,
      returnsFunds: true,
    },
  };
  state.transfers.push(delivery, returned);
  const at = '2026-12-06T19:00:00.000Z';
  expect(canClaimProfit(state, delivery, daniel.id, '2026-12-12T19:00:00.000Z')).toBe(false);
  const disputed = distribution(
    state,
    { action: 'claim', transferId: delivery.id, note: 'No se recibió' },
    daniel,
    at,
  );
  const payload = {
    action: 'resolve_claim',
    transferId: delivery.id,
    cancelled: true,
    destination: 'cash:' + active.id,
    note: 'Ingreso verificado en la caja abierta',
  };
  const resolved = distribution(disputed.state, payload, jhoan, at).state;
  expect(resolved.shifts[0]).toEqual(closedCash);
  expect(cashExpected(resolved, original.id)).toBe(0);
  expect(cashExpected(resolved, active.id)).toBe(700000);
  expect(resolved.transfers.find((line) => line.profitReversal)?.amount).toBe(700000);
  expect(resolved.transfers.find((line) => line.profitShare?.replacesAttemptId === delivery.id)?.status).toBe(
    'requested',
  );
  expect(() => distribution(resolved, payload, jhoan, at)).toThrow(/otro administrador/);
  expect(profitSettlements(resolved.transfers)).toEqual([]);
});

test('A-40 la anulación de una entrega desde una cuenta acredita esa misma cuenta', () => {
  const state = initial();
  const unrelated = crypto.randomUUID();
  state.locations.push({
    ...state.locations[0],
    id: unrelated,
    openingBalance: 50000,
    name: 'Otra cuenta ficticia',
  });
  const requested = distribution(state, { ...proposal, lines: [lines[1]] });
  const approved = twice(requested.state, requested.result.referenceId!);
  const transferId = approved.transfers[0].id;
  const executed = distribution(approved, { action: 'deliver', transferId }, gallo, deliveredAt).state;
  const disputed = distribution(
    executed,
    { action: 'claim', transferId, note: 'Verificar' },
    daniel,
    deliveredAt,
  ).state;
  const cancel = { action: 'resolve_claim', transferId, cancelled: true, note: 'Anulación comprobada' };
  expect(() => distribution(disputed, { ...cancel, destination: unrelated }, jhoan, deliveredAt)).toThrow(
    /movimiento original/,
  );
  const resolved = distribution(disputed, cancel, jhoan, deliveredAt).state;
  expect(locationBalance(resolved, ids.location)).toBe(2500000);
  expect(locationBalance(resolved, unrelated)).toBe(50000);
});

test.each(['misma cuenta', 'cuentas distintas', 'caja cerrada'] as const)(
  'A-40 ambas secuencias de anulación conservan saldos y pendientes en %s',
  (origin) => {
    const state = initial();
    state.locations[0].openingBalance = 1000000;
    state.shifts[0].base = 1000000;
    const drawer = 'cash:' + ids.shift;
    const differentBank = crypto.randomUUID();
    state.locations.push({
      ...state.locations[0],
      id: differentBank,
      openingBalance: 0,
      name: 'Otra cuenta ficticia',
    });
    const from = origin === 'caja cerrada' ? drawer : ids.location;
    const returnTo = origin === 'cuentas distintas' ? differentBank : from;
    const custodian = origin === 'caja cerrada' ? cashier : gallo;
    const requested = distribution(state, { ...proposal, from, lines: [lines[1]] });
    const approved = twice(requested.state, requested.result.referenceId!);
    const delivery = approved.transfers[0];
    const delivered = distribution(
      approved,
      { action: 'deliver', transferId: delivery.id },
      custodian,
      deliveredAt,
    ).state;
    const correction = distribution(delivered, {
      ...proposal,
      from: returnTo,
      correctsId: delivery.id,
      returnsFunds: true,
      lines: [{ recipientId: daniel.id, amount: 100000 }],
      note: 'Devolución vinculada de prueba',
    });
    const approvedReturn = twice(correction.state, correction.result.referenceId!);
    const returned = approvedReturn.transfers.at(-1)!;
    const ready = distribution(
      approvedReturn,
      { action: 'deliver', transferId: returned.id },
      custodian,
      deliveredAt,
    ).state;
    if (origin === 'caja cerrada')
      Object.assign(ready.shifts[0], {
        status: 'closed',
        closedAt: deliveredAt,
        closingReview: { status: 'approved' },
      });
    const originalShifts = structuredClone(ready.shifts);

    for (const order of [
      [delivery, returned],
      [returned, delivery],
    ]) {
      let current = order.reduce(
        (snapshot, line) =>
          distribution(
            snapshot,
            { action: 'claim', transferId: line.id, note: 'Revisar movimiento' },
            daniel,
            '2026-12-06T18:00:00.000Z',
          ).state,
        ready,
      );
      for (const [index, line] of order.entries()) {
        const at = `2026-12-0${6 + index}T19:00:00.000Z`;
        const vote = cmd(
          'profit_distribution',
          {
            action: 'resolve_claim',
            transferId: line.id,
            cancelled: true,
            note: 'Anulación verificada',
            ...(origin === 'caja cerrada' ? { destination: ids.location } : {}),
          },
          jhoan,
          { at },
        );
        const result = applyCommand(current, vote, jhoan, at, access);
        current = result.state;
        expect(applyCommand(current, vote, jhoan, at, access).state.transfers).toEqual(current.transfers);
      }
      expect(locationBalance(current, ids.location)).toBe(origin === 'caja cerrada' ? 1700000 : 1000000);
      expect(locationBalance(current, differentBank)).toBe(0);
      expect(cashExpected(current, ids.shift)).toBe(origin === 'caja cerrada' ? 300000 : 1000000);
      expect(current.shifts).toEqual(originalShifts);
      expect(current.transfers.filter((line) => line.status === 'requested')).toMatchObject([
        { amount: 800000, profitShare: { replacesAttemptId: delivery.id } },
      ]);
      expect(
        current.transfers.find((line) => line.id === returned.id)?.profitShare?.claim?.resolution,
      ).toMatchObject({
        cancelled: true,
        by: jhoan.id,
      });
      expect(profitSettlements(current.transfers)).toEqual([]);
    }
  },
);

test.each(['arqueo activo', 'arqueo terminado', 'turno cerrado'] as const)(
  'A-40 conserva la caja de destino de la devolución con %s',
  (condition) => {
    const state = initial();
    state.settings[0].v4Enabled = true;
    state.locations[0].openingBalance = 0;
    state.shifts[0].base = 1000000;
    const drawer = 'cash:' + ids.shift;
    const create = distribution(state, { ...proposal, from: drawer, lines: [lines[1]] });
    const approved = twice(create.state, create.result.referenceId!);
    const delivery = approved.transfers[0];
    const delivered = distribution(
      approved,
      { action: 'deliver', transferId: delivery.id },
      cashier,
      deliveredAt,
    ).state;
    const correction = distribution(delivered, {
      ...proposal,
      correctsId: delivery.id,
      returnsFunds: true,
      lines: [{ recipientId: daniel.id, amount: 100000 }],
      note: 'Devolución vinculada de prueba',
    });
    const approvedReturn = twice(correction.state, correction.result.referenceId!);
    const returned = approvedReturn.transfers.at(-1)!;
    let current = distribution(
      approvedReturn,
      { action: 'deliver', transferId: returned.id },
      gallo,
      deliveredAt,
    ).state;
    const claimed = '2026-12-06T17:00:00.000Z';
    for (const line of [delivery, returned])
      current = distribution(
        current,
        { action: 'claim', transferId: line.id, note: 'Revisar movimiento' },
        daniel,
        claimed,
      ).state;
    current = distribution(
      current,
      {
        action: 'resolve_claim',
        transferId: delivery.id,
        cancelled: true,
        note: 'Anulación de la entrega',
      },
      jhoan,
      claimed,
    ).state;
    expect(cashExpected(current, ids.shift)).toBe(900000);
    expect(locationBalance(current, ids.location)).toBe(100000);

    const now = '2026-12-06T18:00:00.000Z';
    if (condition === 'turno cerrado') {
      Object.assign(current.shifts[0], {
        status: 'closed',
        closedAt: now,
        closingReview: { status: 'approved' },
      });
    } else {
      current = applyCommand(
        current,
        cmd(
          'start_audit',
          {
            when: 'in_shift',
            scope: 'custom',
            shiftId: ids.shift,
            cash: true,
            items: [],
          },
          gallo,
          { at: now },
        ),
        gallo,
        now,
        access,
      ).state;
      if (condition === 'arqueo terminado') {
        const audit = current.settings[0].auditRequest!;
        current = applyCommand(
          current,
          cmd(
            'v4',
            {
              action: 'submit_audit',
              auditId: audit.id,
              shiftId: ids.shift,
              attempt: 1,
              cash: 900000,
            },
            cashier,
            { at: now },
          ),
          cashier,
          now,
          access,
        ).state;
        expect(current.settings[0].auditId).toBeUndefined();
      }
    }
    const vote = cmd(
      'profit_distribution',
      {
        action: 'resolve_claim',
        transferId: returned.id,
        cancelled: true,
        note: 'Anulación de la devolución',
      },
      jhoan,
      { at: now },
    );
    const reverse = (snapshot: State) => applyCommand(snapshot, vote, jhoan, now, access).state;
    if (condition !== 'arqueo terminado') {
      const before = structuredClone(current);
      expect(() => reverse(current)).toThrow(/caja de destino|cuenta de destino/i);
      expect(current).toEqual(before);
      expect(current.transfers.find((line) => line.id === returned.id)).toMatchObject({ status: 'disputed' });
      expect(current.transfers.some((line) => line.profitReversal?.transferId === returned.id)).toBe(false);
      return;
    }
    const reversed = reverse(current);
    expect(cashExpected(reversed, ids.shift)).toBe(1000000);
    expect(locationBalance(reversed, ids.location)).toBe(0);
    expect(reversed.shifts).toEqual(current.shifts);
    expect(reversed.counts).toEqual(current.counts);
    expect(
      reversed.transfers.filter((line) => line.profitReversal?.transferId === returned.id),
    ).toMatchObject([{ from: ids.location, to: drawer, amount: 100000 }]);
    expect(reverse(reversed).transfers).toEqual(reversed.transfers);
  },
);

test.each(['abierta', 'arqueo', 'cerrada'] as const)(
  'A-40 concilia sin movimientos una devolución ya compensada en la misma caja %s',
  (condition) => {
    const state = initial();
    state.shifts[0].base = 1000000;
    const drawer = 'cash:' + ids.shift;
    const create = distribution(state, { ...proposal, from: drawer, lines: [lines[1]] });
    const approved = twice(create.state, create.result.referenceId!);
    const delivery = approved.transfers[0];
    const delivered = distribution(
      approved,
      { action: 'deliver', transferId: delivery.id },
      cashier,
      deliveredAt,
    ).state;
    const correction = distribution(delivered, {
      ...proposal,
      from: drawer,
      correctsId: delivery.id,
      returnsFunds: true,
      lines: [{ recipientId: daniel.id, amount: 100000 }],
      note: 'Devolución vinculada de prueba',
    });
    const approvedReturn = twice(correction.state, correction.result.referenceId!);
    const returned = approvedReturn.transfers.at(-1)!;
    let current = distribution(
      approvedReturn,
      { action: 'deliver', transferId: returned.id },
      cashier,
      deliveredAt,
    ).state;
    for (const line of [delivery, returned])
      current = distribution(
        current,
        {
          action: 'claim',
          transferId: line.id,
          note: 'Revisar movimiento',
        },
        daniel,
        deliveredAt,
      ).state;
    current = distribution(
      current,
      { action: 'resolve_claim', transferId: delivery.id, cancelled: true, note: 'Entrega anulada' },
      jhoan,
      deliveredAt,
    ).state;
    expect(cashExpected(current, ids.shift)).toBe(1000000);
    if (condition === 'cerrada')
      Object.assign(current.shifts[0], { status: 'closed', closedAt: deliveredAt });
    if (condition === 'arqueo') current.settings[0].auditId = crypto.randomUUID();
    const before = structuredClone(current);
    const returnLine = current.transfers.find((line) => line.id === returned.id)!;
    expect(isProfitLine(returnLine) && profitReversalNeedsDestination(current, returnLine)).toBe(false);
    const vote = cmd(
      'profit_distribution',
      {
        action: 'resolve_claim',
        transferId: returned.id,
        cancelled: true,
        note: 'Ya compensada en la misma caja',
      },
      jhoan,
      { at: deliveredAt },
    );
    const final = applyCommand(current, vote, jhoan, deliveredAt, access).state;
    expect(cashExpected(final, ids.shift)).toBe(1000000);
    expect(final.shifts).toEqual(before.shifts);
    expect(final.counts).toEqual(before.counts);
    expect(final.stock).toEqual(before.stock);
    expect(final.transfers.filter((line) => line.profitReversal)).toEqual(
      before.transfers.filter((line) => line.profitReversal),
    );
    expect(final.transfers.find((line) => line.id === returned.id)?.status).toBe('cancelled');
    expect(applyCommand(final, vote, jhoan, deliveredAt, access).state).toEqual(final);
  },
);

test('A-40 el cajero registra el nuevo intento desde la caja que recibió el reverso', () => {
  const state = initial();
  state.shifts[0].base = 20000;
  const requested = distribution(state, {
    ...proposal,
    from: 'cash:' + ids.shift,
    lines: [{ recipientId: daniel.id, amount: 15000 }],
  });
  const approved = twice(requested.state, requested.result.referenceId!);
  const transferId = approved.transfers[0].id;
  const executed = distribution(approved, { action: 'deliver', transferId }, cashier, deliveredAt).state;
  const closed = { ...executed.shifts[0], status: 'closed' as const, closedAt: deliveredAt };
  executed.shifts[0] = closed;
  const active = { ...state.shifts[0], id: crypto.randomUUID(), base: 0 };
  executed.shifts.push(active);
  const after = '2026-12-06T19:00:00.000Z';
  const disputed = distribution(
    executed,
    { action: 'claim', transferId, note: 'Verificar' },
    daniel,
    after,
  ).state;
  const resolved = distribution(
    disputed,
    {
      action: 'resolve_claim',
      transferId,
      cancelled: true,
      destination: 'cash:' + active.id,
      note: 'Ingreso verificado',
    },
    jhoan,
    after,
  ).state;
  const retry = resolved.transfers.find((line) => line.profitShare?.replacesAttemptId === transferId)!;
  expect(retry).toMatchObject({ from: 'cash:' + active.id, status: 'requested' });
  const inbox = (actor: Actor) => reviewInbox(resolved, actor, access.profiles, adminRequests(resolved));
  expect(inbox(cashier).actionable.find((task) => task.key === retry.id)?.assignees).toEqual([cashier.id]);
  expect(inbox(gallo).waiting.find((task) => task.key === retry.id)?.assignees).toEqual([cashier.id]);
  expect(inbox(daniel).waiting.find((task) => task.key === retry.id)?.assignees).toEqual([cashier.id]);
  expect(redactState(resolved, cashier).cashProfitShares?.map((line) => line.id)).toEqual([retry.id]);
  expect(cashExpected(resolved, active.id)).toBe(15000);
  const completed = applyCommand(
    resolved,
    cmd('profit_distribution', { action: 'deliver', transferId: retry.id }, cashier, {
      shiftId: active.id,
      at: after,
    }),
    cashier,
    after,
    access,
  ).state;
  expect(completed.shifts[0]).toEqual(closed);
  expect(cashExpected(completed, ids.shift)).toBe(5000);
  expect(cashExpected(completed, active.id)).toBe(0);
  expect(completed.transfers.find((line) => line.id === retry.id)).toMatchObject({
    status: 'confirmed',
    executedAt: after,
    executionShiftId: active.id,
  });
});

test('A-40 las entregas antiguas usan la publicación y la devolución se revierte con signo inverso', () => {
  const state = initial();
  const at = '2026-12-09T19:00:00.000Z';
  state.settings[0].profitClaimsPublishedAt = at;
  const returned = {
    id: crypto.randomUUID(),
    type: 'profit' as const,
    from: 'partner',
    to: ids.location,
    by: gallo.id,
    recipientId: daniel.id,
    amount: 100000,
    notes: 'Devolución ficticia',
    at: '2026-11-04T21:00:00.000Z',
    status: 'in_transit' as const,
    votes: [],
    executedAt: '2026-11-04T21:00:00.000Z',
    executedBy: gallo.id,
    profitShare: { requestId: crypto.randomUUID(), period, approvals: [], returnsFunds: true },
  };
  state.transfers.push(returned);
  expect(canClaimProfit(state, returned, daniel.id, at)).toBe(true);
  expect(locationBalance(state, ids.location)).toBe(2600000);
  const disputed = distribution(
    state,
    { action: 'claim', transferId: returned.id, note: 'Revisar devolución' },
    daniel,
    at,
  );
  const resolved = distribution(
    disputed.state,
    {
      action: 'resolve_claim',
      transferId: returned.id,
      cancelled: true,
      destination: ids.location,
      note: 'Reverso verificado',
    },
    jhoan,
    at,
  ).state;
  expect(locationBalance(resolved, ids.location)).toBe(2500000);
  expect(resolved.transfers.find((line) => line.profitReversal)?.notes).toBe('Devolución anulada');
  expect(resolved.transfers.find((line) => line.profitShare?.replacesAttemptId === returned.id)?.status).toBe(
    'requested',
  );
});

test('la API conserva la cola, autoriza al cajero custodio y debita una sola vez', async () => {
  const backend = await PgBackend.create();
  try {
    const branchId = (await backend.platform(admin.id, 'access')).legacyBranchId;
    const gateway = createGateway({ backend, allowedOrigins: [], now: () => new Date(NOW) });
    const snapshot = async (actor: Actor) => {
      const response = await gateway(
        new Request('http://localhost/dexter/snapshot', { headers: headers(actor) }),
      );
      expect(response.ok).toBe(true);
      return response.json();
    };
    const headers = (actor: Actor) => ({
      authorization: 'Bearer ' + actor.id,
      'x-branch-id': branchId,
      'x-device-id': actor.deviceId,
      'x-device-token': 'test-device-token',
    });
    const send = async (actor: Actor, operation: Command) => {
      const response = await gateway(
        new Request('http://localhost/dexter/commands', {
          method: 'POST',
          headers: headers(actor),
          body: JSON.stringify({ commands: [operation] }),
        }),
      );
      expect(response.ok).toBe(true);
      return (await response.json()).results[0];
    };
    const command = (actor: Actor, payload: Record<string, unknown>) =>
      cmd('profit_distribution', payload, actor, { branchId });
    const request = await send(
      admin,
      command(admin, {
        ...proposal,
        from: 'cash:' + ids.shift,
        lines: [{ recipientId: admin.id, amount: 15000 }],
      }),
    );
    expect(request).toMatchObject({ status: 'accepted' });
    expect((await snapshot(cashier)).state.cashProfitShares).toEqual([]);
    const approval = { action: 'approve', requestId: request.referenceId };
    for (const actor of [admin, other])
      expect(await send(actor, command(actor, approval))).toMatchObject({ status: 'accepted' });
    const [share] = (await snapshot(cashier)).state.cashProfitShares;
    expect(share).toMatchObject({ amount: 15000, recipientName: admin.name });
    const delivery = { action: 'deliver', transferId: share.id, evidenceId: ids.photo };
    const offline = await send(cashier, command(cashier, { ...delivery, offline: true }));
    expect(offline).toMatchObject({ status: 'conflict', code: 'ONLINE_REQUIRED', finalRejection: true });
    await backend.db.query(
      'update public.attachments set data=data || \'{"status":"uploaded"}\' where id=$1',
      [ids.photo],
    );
    const operation = command(cashier, delivery);
    const result = await send(cashier, operation);
    expect(result).toMatchObject({ status: 'accepted' });
    expect(await send(cashier, operation)).toEqual(result);
    const final = (await snapshot(admin)).state;
    expect(cashExpected(final, ids.shift)).toBe(5000);
    expect(final.transfers).toHaveLength(1);
    expect((await snapshot(cashier)).state.cashProfitShares).toEqual([]);
  } finally {
    await backend.db.close();
  }
});
