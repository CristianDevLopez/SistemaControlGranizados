import { describe, expect, it } from 'vitest';
import { applyCommand, cashExpected, stockBalances, visibleClosingPreview } from '../src/domain/engine.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import { requestStatus, withdrawBlock } from '../src/domain/withdraw-request.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, NOW, other, run } from './support/fixture.ts';

// AC-10: quien pidió algo por error lo retira mientras está pendiente y antes de entregar el cierre.
// Queda «Retirada», sin efecto (igual que un rechazo), y después puede pedir lo correcto. Que retirar
// deje lo mismo que rechazar en el cierre se prueba en las matrices de daños y anulaciones.

let clock = NOW;
const later = () => {
  clock = new Date(Date.parse(clock) + 600e3).toISOString();
};
const step = (s: State, type: Parameters<typeof cmd>[0], payload: Record<string, unknown>, actor: Actor) => {
  later();
  return applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );
};
const size = () => fixture().sizes[0].id;
const cup = () => `cup:${size()}`;

function ready() {
  clock = NOW;
  const state = fixture();
  state.settings[0].v4Enabled = true;
  state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    article: `package:${size()}`,
    quantity: 1,
    reason: 'initial',
    referenceId: crypto.randomUUID(),
    by: ids.admin,
    at: NOW,
  });
  return run(state, 'open_package', { sizeId: size() }).state;
}

function sell(state: State) {
  const created = step(
    state,
    'create_order',
    { lines: [{ flavorId: ids.flavor, sizeId: size(), quantity: 1 }] },
    cashier,
  );
  const orderId = created.result.referenceId!;
  const paid = step(created.state, 'pay', { orderId, deliver: true }, cashier).state;
  return { state: paid, orderId };
}

/** Una solicitud pendiente de cada tipo que se puede retirar, hecha por el cajero. */
const kinds = {
  'anulación de venta': (state: State) => {
    const sale = sell(state);
    return step(
      sale.state,
      'request_void',
      { orderId: sale.orderId, voidReason: 'Se registró dos veces', evidenceId: ids.photo },
      cashier,
    );
  },
  daño: (state: State) =>
    step(
      state,
      'report_damage',
      {
        loss: {
          kind: 'cups',
          sizeId: size(),
          quantity: 2,
          reasonType: 'Derrame',
          from: NOW,
          until: clock,
          notes: 'Se cayeron',
          evidenceId: ids.photo,
        },
      },
      cashier,
    ),
  'cambio de medio de pago': (state: State) => {
    const sale = sell(state);
    return step(sale.state, 'request_payment_change', { orderId: sale.orderId, notes: 'Era Nequi' }, cashier);
  },
  'anulación de apertura': (state: State) =>
    step(
      state,
      'v4',
      {
        action: 'request_opening_void',
        kind: 'package',
        openingId: state.packages.at(-1)!.id,
        reason: 'Se tocó sin querer',
      },
      cashier,
    ),
};

const withdraw = (state: State, requestId: string, actor: Actor = cashier, extra = {}) =>
  step(state, 'withdraw_request', { requestId, ...extra }, actor);
const own = (state: State, requestId: string) => {
  const view = employeeView(state, cashier, clock);
  return [...(view.ownRequests ?? []), ...(view.ownPaymentChanges ?? [])].find((r) => r.id === requestId);
};

describe('retirar una solicitud', () => {
  for (const [name, ask] of Object.entries(kinds))
    it(`${name}: el cajero la retira, queda «Retirada» y no cambia nada`, () => {
      const start = ready();
      const asked = ask(start);
      const requestId = asked.result.referenceId!;
      expect(own(asked.state, requestId)).toMatchObject({ status: 'pending', withdrawable: true });
      const done = withdraw(asked.state, requestId);
      expect(done.result.message).toBe('Solicitud retirada. Si te equivocaste, pide la correcta.');
      const request = done.state.requests.find((r) => r.id === requestId)!;
      expect(request).toMatchObject({
        status: 'rejected',
        reviewedBy: cashier.id,
        resolutionNotes: 'Retirada por quien la pidió.',
      });
      expect(request.withdrawnAt).toBe(clock);
      expect(requestStatus(request)).toBe('withdrawn');
      // El cajero la ve tachada y ya no puede retirarla otra vez.
      expect(own(done.state, requestId)).toMatchObject({ withdrawnAt: clock, withdrawable: false });
      expect(() => withdraw(done.state, requestId)).toThrow('Solicitud pendiente');
      // Sin efecto: el inventario y la plata quedan como antes de pedirla.
      expect(stockBalances(done.state)).toEqual(stockBalances(asked.state));
      expect(cashExpected(done.state, ids.shift)).toBe(cashExpected(asked.state, ids.shift));
      expect(done.state.payments).toEqual(asked.state.payments);
      expect(done.state.packages.every((p) => !p.voidedAt)).toBe(true);
      for (const order of done.state.orders) expect(order.status).toBe('paid');
      // Lo pendiente deja de explicar el cierre.
      const preview = visibleClosingPreview(done.state, done.state.shifts[0]);
      expect(preview.cashFlow.voids).toBe(0);
    });

  it('después de retirarla puede pedir la correcta', () => {
    const asked = kinds['anulación de venta'](ready());
    const order = asked.state.requests.at(-1)!.referenceId!;
    const done = withdraw(asked.state, asked.result.referenceId!).state;
    const again = step(
      done,
      'request_void',
      { orderId: order, voidReason: 'Error en el pedido', evidenceId: ids.photo },
      cashier,
    );
    expect(again.state.requests.filter((r) => r.type === 'void').map(requestStatus)).toEqual([
      'withdrawn',
      'pending',
    ]);
  });

  it('solo la retira quien la pidió', () => {
    const asked = kinds.daño(ready());
    const id = asked.result.referenceId!;
    expect(() => withdraw(asked.state, id, admin)).toThrow('Solo quien hizo la solicitud puede retirarla.');
    expect(withdrawBlock(asked.state, other, asked.state.requests.at(-1)!)).toBe(
      'Solo quien hizo la solicitud puede retirarla.',
    );
  });

  it('sin conexión no se retira, aunque sea desde el equipo del turno', () => {
    const asked = kinds.daño(ready());
    const id = asked.result.referenceId!;
    expect(() => withdraw(asked.state, id, { ...cashier, online: false })).toThrow(
      'Retirar una solicitud requiere conexión.',
    );
    expect(() => withdraw(asked.state, id, cashier, { offline: true })).toThrow(
      'Retirar una solicitud requiere conexión.',
    );
    expect(asked.state.requests.find((request) => request.id === id)?.status).toBe('pending');
  });

  it('retirar nunca aprueba, aunque el pedido diga «approve»', () => {
    const asked = kinds['anulación de venta'](ready());
    const done = withdraw(asked.state, asked.result.referenceId!, cashier, { approve: true }).state;
    expect(done.requests.at(-1)!.status).toBe('rejected');
    expect(done.orders[0].status).toBe('paid');
    // Aprobarla habría devuelto el vaso: los vasos quedan como después de la venta.
    expect(stockBalances(done)[cup()]).toBe(stockBalances(asked.state)[cup()]);
  });

  it('una ya decidida no se retira, ni otros tipos de solicitud', () => {
    const asked = kinds.daño(ready());
    const id = asked.result.referenceId!;
    const decided = step(asked.state, 'resolve_request', { requestId: id, approve: false }, admin).state;
    expect(() => withdraw(decided, id)).toThrow('Solicitud pendiente');
    const sale = sell(ready());
    const unpaid = structuredClone(sale.state);
    unpaid.requests.push({
      id: crypto.randomUUID(),
      type: 'unpaid',
      by: cashier.id,
      at: clock,
      status: 'pending',
      notes: 'No pagó',
      referenceId: sale.orderId,
    });
    expect(() => withdraw(unpaid, unpaid.requests.at(-1)!.id)).toThrow('Solicitud pendiente');
  });

  it('con el turno cerrado el cajero ya no la retira: la decide un admin', () => {
    const asked = kinds['anulación de venta'](ready());
    const closed = structuredClone(asked.state);
    closed.shifts[0].status = 'closed';
    const request = closed.requests.at(-1)!;
    expect(withdrawBlock(closed, cashier, request)).toBe(
      'El turno ya se cerró: ahora la decide un administrador.',
    );
    expect(own(closed, request.id)).toMatchObject({ withdrawable: false });
  });

  it('un admin que pidió una anulación también la puede retirar', () => {
    const sale = sell(ready());
    const asked = step(
      sale.state,
      'request_void',
      { orderId: sale.orderId, voidReason: 'Se registró dos veces', evidenceId: ids.photo },
      admin,
    );
    const done = withdraw(asked.state, asked.result.referenceId!, admin).state;
    expect(requestStatus(done.requests.at(-1)!)).toBe('withdrawn');
    expect(done.orders[0].status).toBe('paid');
  });
});
