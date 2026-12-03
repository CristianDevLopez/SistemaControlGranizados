import { describe, expect, it } from 'vitest';
import { applyCommand, locationBalance, redactState } from '../src/domain/engine.ts';
import {
  moneyBalances,
  outlaysByOrigin,
  pendingRemittances,
  transferInMonth,
} from '../src/domain/financial-month.ts';
import { logistics } from '../src/domain/logistics-report.ts';
import type { Expense, Shipment, Transfer } from '../src/domain/types.ts';
import { v4ExportRows } from '../src/lib/v4-export.ts';
import { admin, cashier, cmd, fixture, ids, other } from './support/fixture.ts';

const paidAt = '2026-11-26T15:00:00.000Z';
const reviewAt = '2026-12-03T16:00:00.000Z';
const freight = 'Flete Medellín–Tarazá';
const furniture = 'Mobiliario y equipos';
const commission = 'Comisión de compra';

function example() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  const shipment: Shipment = {
    id: crypto.randomUUID(),
    at: paidAt,
    by: admin.id,
    supplier: 'Proveedor de ensayo',
    from: 'Medellín',
    items: [{ article: 'sealed_bag:' + ids.flavor, quantity: 76, unitCost: 10000 }],
    status: 'received',
    notes: '',
  };
  state.shipments.push(shipment);
  const expense: Expense = {
    id: crypto.randomUUID(),
    at: paidAt,
    by: admin.id,
    source: 'treasury',
    locationId: ids.location,
    status: 'approved',
    approvedBy: other.id,
    category: 'Transporte',
    amount: 500000,
    supplier: 'Transporte de ensayo',
    notes: 'Pago único',
    shipmentIds: [shipment.id],
  };
  state.expenses.push(expense, { ...expense, id: crypto.randomUUID(), amount: 380000, category: commission });
  const payload = {
    action: 'correct_expense',
    operation: 'split',
    expenseId: expense.id,
    version: 0,
    reason: 'Separar el pago del ensayo',
    splits: [
      { category: freight, amount: 380000 },
      { category: furniture, amount: 120000, notes: 'Sillas y canastas de ensayo' },
    ],
  };
  return { state, expense, shipment, payload };
}

const third = { ...admin, id: ids.third };
const decision = (requestId: string, approve: boolean, actor = other) =>
  cmd('resolve_change', { requestId, approve }, actor, { at: reviewAt });

describe('P2 · Gastos y logística', () => {
  it('mantiene un solo pago y el mes original durante el desglose, rechazo y reversión', () => {
    const { state, expense, shipment, payload } = example();
    const amount = locationBalance(state, ids.location);
    expect(logistics(state, '2026-11').totals).toEqual({ freight: 500000, commission: 380000, other: 0 });

    const proposer = cmd('v4', payload, third, { at: reviewAt });
    const pending = applyCommand(state, proposer, third, reviewAt);
    const reference = pending.result.referenceId!;
    expect(pending.state.expenses).toEqual(state.expenses);
    expect(() => applyCommand(pending.state, decision(reference, true, admin), admin, reviewAt)).toThrow(
      /custodio/i,
    );
    expect(() => applyCommand(pending.state, decision(reference, true, third), third, reviewAt)).toThrow(
      /Otro administrador/,
    );
    expect(applyCommand(pending.state, decision(reference, false), other, reviewAt).state.expenses).toEqual(
      state.expenses,
    );
    const approved = applyCommand(pending.state, decision(reference, true), other, reviewAt).state;

    expect(approved.expenses).toHaveLength(2);
    expect(approved.expenses[0]).toMatchObject({
      id: expense.id,
      amount: 500000,
      businessDate: '2026-11-26',
    });
    expect(locationBalance(approved, ids.location)).toBe(amount);
    expect(outlaysByOrigin(approved, '2026-11')).toEqual([
      { id: ids.location, label: 'Cuenta de prueba', expenses: 880000, purchases: 0 },
    ]);
    expect(logistics(approved, '2026-11').totals).toEqual({ freight: 380000, commission: 380000, other: 0 });
    expect(logistics(approved, '2026-11').shipments[0].costs).toMatchObject({
      freight: 380000,
      commission: 380000,
    });
    expect(logistics(approved, '2026-12').expenses).toEqual([]);
    const exports = v4ExportRows(approved, { from: '2026-11-01', to: '2026-11-30' });
    expect(
      exports.gastos_clasificados.filter((row) => row.pago_id === expense.id).map((row) => row.amount),
    ).toEqual([380000, 120000]);
    expect(exports.logistica[0]).toMatchObject({ envio: shipment.id, flete: 380000, comision: 380000 });
    expect(exports.correcciones_compras_gastos[0]).toMatchObject({
      mes_contable: '2026-11',
      estado: 'approved',
    });

    const undo = applyCommand(
      approved,
      cmd(
        'v4',
        {
          ...payload,
          operation: 'undo_split',
          version: 1,
        },
        third,
        { at: reviewAt },
      ),
      third,
      reviewAt,
    );
    const reverted = applyCommand(
      undo.state,
      decision(undo.result.referenceId!, true),
      other,
      reviewAt,
    ).state;
    expect(reverted.expenses[0]).not.toHaveProperty('splits');
    expect(locationBalance(reverted, ids.location)).toBe(amount);
    expect(logistics(reverted, '2026-11').totals.freight).toBe(500000);
  });

  it('valida pesos, categorías, permisos, versión y enlaces en el mismo local', () => {
    const { state, expense, shipment, payload } = example();
    const submit = (patch: Record<string, unknown>, actor = admin) =>
      applyCommand(state, cmd('v4', { ...payload, ...patch }, actor, { at: reviewAt }), actor, reviewAt);
    expect(() => submit({}, cashier)).toThrow();
    expect(() => submit({ version: 2 })).toThrow(/registro cambió/);
    expect(() =>
      submit({
        splits: [
          { category: freight, amount: 100 },
          { category: furniture, amount: 200 },
        ],
      }),
    ).toThrow(/sumar exactamente/);
    expect(() =>
      submit({
        splits: [
          { category: freight, amount: 380000 },
          { category: freight, amount: 120000 },
        ],
      }),
    ).toThrow(/categorías diferentes/);
    const approved = submit({});
    const applied = applyCommand(
      approved.state,
      decision(approved.result.referenceId!, true),
      other,
      reviewAt,
    ).state;
    const link = {
      ...payload,
      operation: 'link_shipments',
      version: 1,
      category: furniture,
      shipmentIds: [shipment.id],
    };
    expect(() => applyCommand(applied, cmd('v4', link, admin, { at: reviewAt }), admin, reviewAt)).toThrow(
      /Solo se vinculan/,
    );
    expect(() =>
      applyCommand(
        applied,
        cmd(
          'v4',
          {
            ...link,
            category: freight,
            shipmentIds: [crypto.randomUUID()],
          },
          admin,
          { at: reviewAt },
        ),
        admin,
        reviewAt,
      ),
    ).toThrow(/envíos disponibles/);
    const cashExpense = {
      ...applied.expenses[0],
      source: 'cash' as const,
      shiftId: ids.shift,
      id: expense.id,
    };
    expect(redactState({ ...applied, expenses: [cashExpense] }, cashier).expenses[0]).not.toHaveProperty(
      'splits',
    );
  });

  it('distribuye por bolsas y cajas configuradas y conserva los daños y faltantes', () => {
    const { state, expense, shipment } = example();
    const second = { ...shipment, id: crypto.randomUUID(), items: [{ ...shipment.items[0], quantity: 4 }] };
    shipment.items[0].quantity = 5;
    state.shipments.push(second);
    state.settings[0].purchase = {
      logistics: { bagsPerBox: 5, freightPerBox: 20000, commissionPerBag: 5000 },
    };
    expense.category = 'Flete histórico';
    state.expenses[1].category = 'Comisiones de compras';
    state.expenses.forEach((item) => {
      item.shipmentIds = [shipment.id, second.id];
    });
    const article = shipment.items[0].article;
    state.receipts = [
      {
        id: crypto.randomUUID(),
        shipmentId: shipment.id,
        by: cashier.id,
        at: paidAt,
        items: { [article]: 4 },
        damaged: { [article]: 2 },
        reviewed: { [article]: { good: 1, by: other.id, at: reviewAt, notes: '' } },
        missing: { [article]: 'lost' },
        expected: { [article]: 5 },
        evidenceId: '',
        notes: '',
      },
    ];
    const report = logistics(state);
    expect(report.shipments.map((row) => row.costs.freight)).toEqual([250000, 250000]);
    expect(report.shipments[0]).toMatchObject({ sent: 50000, received: 30000, losses: 20000 });
    expect(
      report.expenses
        .find((row) => row.expense.id === expense.id)
        ?.shares.reduce((sum, row) => sum + row.amount, 0),
    ).toBe(500000);
    expect(report.shipments.map((row) => row.costs.commission)).toEqual([211111, 168889]);
    state.settings[0].purchase.logistics!.bagsPerBox = 4;
    expect(logistics(state).shipments.map((row) => row.costs.freight)).toEqual([333333, 166667]);
  });
});

it('muestra remanentes del mes del turno y respeta el saldo previo a la confirmación', () => {
  const { state } = example();
  state.shifts[0].businessDate = '2026-11-30';
  const transfer: Transfer = {
    id: crypto.randomUUID(),
    by: cashier.id,
    from: 'cash:' + ids.shift,
    shiftId: ids.shift,
    to: ids.location,
    recipientId: admin.id,
    status: 'in_transit',
    type: 'transfer',
    at: '2026-12-01T12:00:00.000Z',
    executedAt: '2026-12-01T12:00:00.000Z',
    amount: 45000,
    notes: 'Remanente de cierre',
    votes: [],
  };
  state.transfers.push(transfer);
  expect(transferInMonth(state, transfer, '2026-11')).toBe(true);
  expect(transferInMonth(state, transfer, '2026-12')).toBe(false);
  expect(pendingRemittances(state, state.transfers)).toEqual([transfer]);
  const blind = redactState(state, admin);
  expect(pendingRemittances(blind, blind.transfers)[0]).toMatchObject({ blindReceipt: true, amount: 0 });
  const nov = moneyBalances(state, '2026-11', new Date(reviewAt)).accounts[0].amount;
  transfer.status = 'confirmed';
  transfer.confirmedAt = reviewAt;
  expect(pendingRemittances(state, state.transfers)).toEqual([]);
  expect(moneyBalances(state, '2026-11', new Date(reviewAt)).accounts[0].amount).toBe(nov);
  expect(moneyBalances(state, '2026-12', new Date(reviewAt)).accounts[0].amount).toBe(nov + 45000);
});
