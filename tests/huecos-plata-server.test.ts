import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgBackend } from './support/backend.ts';
import { createGateway } from '../src/server/gateway.ts';
import { closingPreview, visibleClosingArticles, visibleClosingPreview } from '../src/domain/engine.ts';
import { currentPayments } from '../src/domain/payment-methods.ts';
import { admin, cashier, cmd, ids, NOW, other } from './support/fixture.ts';
import type { Actor, Command, CommandType } from '../src/domain/types.ts';

// Hueco 1 por API y PostgreSQL: cambiar efectivo a transferencia en la revisión del cierre queda pendiente,
// otro admin lo aprueba y se guarda sin modificar el pago original (los pagos son inmutables).

let db: PgBackend, gateway: ReturnType<typeof createGateway>, branchId: string;
beforeAll(async () => {
  db = await PgBackend.create();
  branchId = (await db.platform(admin.id, 'access')).legacyBranchId;
  gateway = createGateway({ backend: db, allowedOrigins: [], now: () => new Date(NOW) });
  await db.db.query('update public.settings set data=data||$1', [{ v4Enabled: true }]);
}, 60000);
afterAll(async () => {
  await db?.db.close();
});

async function send(command: Command, actor: Actor) {
  const response = await gateway(
    new Request('http://localhost/dexter/commands', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actor.id}`,
        'x-device-id': actor.deviceId,
        'x-device-token': 'test-device-token',
        'x-branch-id': branchId,
      },
      body: JSON.stringify({ commands: [{ ...command, branchId }] }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()).results[0];
}

async function accepted(type: CommandType, payload: Record<string, unknown>, actor: Actor = cashier) {
  const result = await send(cmd(type, payload, actor), actor);
  expect(result, JSON.stringify(result)).toMatchObject({ status: 'accepted' });
  return result;
}

it('cambiar efectivo a transferencia en la revisión del cierre se aprueba y se guarda en PostgreSQL', async () => {
  let state = (await db.load()).state;
  const sale = await accepted('create_order', {
    lines: [{ flavorId: ids.flavor, sizeId: state.sizes[0].id, quantity: 1 }],
  });
  const orderId = sale.referenceId;
  await accepted('pay', { orderId, deliver: true });
  state = (await db.load()).state;
  const original = state.payments.find((payment) => payment.orderId === orderId)!;
  expect(original.method ?? 'cash').toBe('cash');

  // El cliente pagó por transferencia, pero quedó en efectivo: el conteo sale corto en ese valor.
  await accepted('v4', { action: 'start_closing', shiftId: ids.shift });
  state = (await db.load()).state;
  const shift = state.shifts.find((item) => item.id === ids.shift)!;
  const cash = closingPreview(state, ids.shift).expectedCash - original.amount;
  const items = Object.fromEntries(visibleClosingArticles(state, shift).map(({ id }) => [id, 0]));
  const count = { kind: 'closing', shiftId: ids.shift, cash, items, blind: true };
  await accepted('submit_blind_count', { ...count, attempt: 1 });
  state = (await db.load()).state;
  const second = await accepted('submit_blind_count', {
    ...count,
    attempt: 2,
    preview: visibleClosingPreview(
      state,
      state.shifts.find((item) => item.id === ids.shift)!,
    ),
    notes: 'Volví a contar y confirmo el faltante.',
  });
  await accepted('submit_closing', {
    shiftId: ids.shift,
    countId: second.referenceId,
    retained: cash,
    sent: 0,
    verified: true,
    cashTotal: original.amount,
    transferTotal: 0,
  });
  state = (await db.load()).state;
  expect(state.shifts[0]).toMatchObject({ status: 'closed', closingReview: { status: 'pending' } });

  // Un admin propone el cambio; queda pendiente y nada se guarda todavía.
  const command = cmd(
    'v4',
    {
      action: 'closing_proposal',
      shiftId: ids.shift,
      adjust: true,
      notes: 'Era transferencia',
      corrections: [
        {
          kind: 'payment',
          orderId,
          method: 'transfer',
          accountId: ids.location,
          verified: true,
          notes: 'El cliente pagó por transferencia',
        },
      ],
    },
    other,
  );
  const proposal = await send(command, other);
  expect(proposal.status).toBe('accepted');
  expect(proposal.message).toBe('Enviado a otro admin. El cierre se confirma cuando lo apruebe.');
  // Si el equipo pierde la respuesta, la cola reenvía el mismo comando.
  expect(await send(command, other)).toEqual(proposal);
  state = (await db.load()).state;
  expect(state.shifts[0].v4Reviews).toHaveLength(1);
  expect(state.payments.filter((payment) => payment.orderId === orderId)).toEqual([original]);

  // Otro admin lo aprueba y PostgreSQL lo guarda.
  await accepted(
    'v4',
    {
      action: 'closing_resolve',
      shiftId: ids.shift,
      proposalId: proposal.referenceId,
      approve: true,
      notes: 'Ingreso visto en la cuenta',
    },
    admin,
  );
  state = (await db.load()).state;
  const payments = state.payments.filter((payment) => payment.orderId === orderId);
  expect(payments.find((payment) => payment.id === original.id)).toEqual(original);
  expect(payments.find((payment) => payment.reversesId === original.id)).toMatchObject({
    amount: -original.amount,
    type: 'refund',
  });
  expect(currentPayments(payments).map((payment) => [payment.method, payment.amount])).toEqual([
    ['transfer', original.amount],
  ]);
  expect(state.shifts[0].closingReview?.status).toBe('approved');
  expect(state.requests.filter((request) => request.merma?.article === 'cash')).toHaveLength(0);
});
