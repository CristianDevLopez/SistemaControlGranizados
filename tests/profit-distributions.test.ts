import { expect, test } from 'vitest';
import { applyCommand, cashExpected, locationBalance, redactState } from '../src/domain/engine.ts';
import {
  isProfitLine,
  previousProfitPeriod,
  profitAmount,
  profitSettlements,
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

test('Para mí asigna la entrega al custodio y luego la confirmación a su socio', () => {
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
  expect(inbox(delivered, daniel).actionable.find((task) => task.key === sh.id)?.effect).toBe(
    'Confirmar la recepción',
  );
  const settled = distribution(
    delivered,
    { action: 'confirm', transferId: sh.id },
    daniel,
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
  expect(delivered.state.transfers[0].status).toBe('in_transit');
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
