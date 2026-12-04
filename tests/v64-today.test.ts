import { describe, expect, it } from 'vitest';
import { addDays } from '../src/domain/business-date.ts';
import { dashboardData } from '../src/domain/dashboard.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import { applyCommand } from '../src/domain/engine.ts';
import { goalOccurrences } from '../src/domain/goals.ts';
import { purchaseNoticeDate } from '../src/domain/purchase-plan.ts';
import { displayTodayCups, todayData } from '../src/domain/today.ts';
import { operatingDay } from '../src/domain/operating-day.ts';
import type { Order, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, order, other, support } from './support/fixture.ts';

const monday = '2026-11-02';
const sunday = '2026-11-08';
const at = '2026-11-09T10:59:59.000Z';
const weekly = {
  period: 'week',
  startsAt: monday + 'T05:00:00.000Z',
  endsAt: addDays(sunday, 1) + 'T05:00:00.000Z',
  cups: 500,
  amount: 1234567,
  repeatWeekly: true,
};
const salesRange = { from: monday, to: '2026-11-22', shiftId: '' };

function goalCommand(state: State, payload: Record<string, unknown>, now = at, actor = admin) {
  return applyCommand(state, cmd('save_goal', payload, actor, { at: now }), actor, now);
}

describe('Hoy por día operativo', () => {
  it('respeta el día congelado del turno, el corte vigente, la hora real y los vasos físicos del ticket', () => {
    const state = fixture();
    const sold = { ...order(state, 3).order, businessDate: undefined };
    state.shifts[0].businessDate = sunday;
    state.settings[0].operatingCutoffs = [
      { id: 'cutoff', minutes: 420, effectiveDate: '2026-11-09', approvedAt: at, by: admin.id },
    ];
    state.orders = [
      { ...sold, status: 'paid', paidAt: '2026-11-09T11:25:00.000Z', total: 30000 },
      { ...sold, id: 'other', status: 'void_requested', paidAt: at, total: 17000 },
      { ...sold, id: 'voided', status: 'voided', paidAt: at, total: 99000 },
      {
        ...sold,
        id: 'cooler',
        status: 'paid',
        paidAt: at,
        total: 23000,
        lines: [{ ...sold.lines[0], recipe: { ...sold.lines[0].recipe!, cups: 0 } }],
      },
    ];
    const before = '2026-11-09T11:59:59.999Z';
    expect(operatingDay(state.settings[0], before)).toBe(sunday);
    const data = todayData(state, before, true);
    const today = displayTodayCups(data.cups, sunday);
    expect(today).toMatchObject({ count: 6, goal: undefined });
    expect(today.series[0].hours.slice(5, 7)).toEqual([3, 3]);
    expect(data.money).toMatchObject({ sales: 70000, ticket: 70000 / 3, month: 70000 });
    const after = '2026-11-09T12:00:00.000Z';
    expect(operatingDay(state.settings[0], after)).toBe('2026-11-09');
    expect(todayData(state, after, true).money).toMatchObject({ sales: 0, ticket: 0, month: 70000 });
    expect(dashboardData(state, { from: sunday, to: sunday, shiftId: '' }).amount).toBe(70000);
  });

  it('usa los cuatro días equivalentes disponibles, incluidos turnos con cero ventas y semanas con huecos', () => {
    const state = fixture();
    const sold = order(state, 2).order;
    const makeSale = (businessDate: string): Order => ({
      ...sold,
      id: businessDate,
      status: 'paid',
      businessDate,
      paidAt: businessDate + 'T16:00:00Z',
    });
    state.orders = [-7, -21, -28, -42, -56, -1].map((gap) => makeSale(addDays(monday, gap)));
    state.shifts = [{ ...state.shifts[0], businessDate: addDays(monday, -14) }];
    const data = todayData(state, monday + 'T18:00:00Z').cups;
    const today = displayTodayCups(data, monday);
    expect(today.series.map(({ day }) => day)).toEqual([0, -7, -14, -21, -28].map((n) => addDays(monday, n)));
    expect(today.series[2].hours.every((n) => n === 0)).toBe(true);
  });

  it('entrega solo cantidades en el resumen laboral y conserva el cobro local sin duplicarlo en la vista', () => {
    const { state, order: open } = order(fixture(), 2);
    const confirmed = goalCommand(state, weekly).state;
    for (const actor of [cashier, support]) {
      const view = employeeView(confirmed, actor, at);
      expect(view.goals).toEqual([]);
      expect(view.todayCups?.weeklyGoals[0]).toEqual({
        id: `${confirmed.goals[0].id}:${monday}`,
        from: monday,
        to: sunday,
        cups: 500,
        actualCups: 0,
      });
      expect(JSON.stringify(view.todayCups)).not.toContain(String(weekly.amount));
    }
    const clock = '2026-10-23T16:00:00.000Z';
    const view = employeeView(confirmed, cashier, clock);
    const paid = cmd('pay', { orderId: open.id }, cashier, { at: clock });
    const first = applyCommand(view, paid, cashier, clock).state;
    const second = employeeView(applyCommand(first, paid, cashier, clock).state, cashier, clock);
    expect(displayTodayCups(first.todayCups!, '2026-10-23').count).toBe(2);
    expect(second.todayCups).toEqual(first.todayCups);
  });

  it('avisa con tres días o menos según la fecha que calcula Pedido', () => {
    expect(purchaseNoticeDate({ today: monday, firstOrder: '2026-11-05' })).toBe('2026-11-05');
    expect(purchaseNoticeDate({ today: monday, firstOrder: '2026-11-06' })).toBeNull();
    expect(purchaseNoticeDate({ today: monday, firstOrder: null })).toBeNull();
    expect(purchaseNoticeDate({ today: monday, firstOrder: '2026-11-01' })).toBe('2026-11-01');
  });
});

describe('Metas editables, archivables y semanales', () => {
  it('mantiene una ocurrencia de lunes a domingo y las semanas completadas conservan su meta', () => {
    const { state, result } = goalCommand(fixture(), weekly);
    const edit = {
      ...weekly,
      cups: 650,
      goalId: result.referenceId,
      goalRevision: 0,
    };
    const now = '2026-11-09T11:00:00.000Z';
    const edited = goalCommand(state, edit, now, other).state;
    expect(edited.goals).toHaveLength(1);
    const occurrences = goalOccurrences(edited.goals, salesRange.from, salesRange.to);
    expect(occurrences.map(({ from, to, cups }) => [from, to, cups])).toEqual([
      [monday, sunday, 500],
      ['2026-11-09', '2026-11-15', 650],
      ['2026-11-16', '2026-11-22', 650],
    ]);
    expect(new Set(occurrences.map((occurrence) => occurrence.id)).size).toBe(3);
    expect(edited.goals[0].history?.[0]).toMatchObject({
      by: other.id,
      at: now,
      before: { cups: 500 },
      after: { cups: 650 },
    });
    expect(() => goalCommand(edited, edit, now)).toThrow('La meta cambió.');
    expect(() => goalCommand(edited, weekly, now)).toThrow('Ya existe una meta semanal repetida.');
    expect(() => goalCommand(fixture(), { ...weekly, endsAt: sunday + 'T05:00:00Z' })).toThrow(
      'La primera semana',
    );
    expect(() => goalCommand(fixture(), weekly, at, cashier)).toThrow('requiere un administrador');
    const archived = goalCommand(
      edited,
      { action: 'archive', goalId: result.referenceId, goalRevision: 1 },
      now,
    ).state;
    expect(archived.goals[0]).toMatchObject({
      archive: { at: now, by: admin.id },
      history: expect.any(Array),
    });
    expect(dashboardData(archived, salesRange).goals).toEqual([]);
    expect(todayData(archived, now).cups.weeklyGoals).toEqual([]);
    expect(() => goalCommand(archived, { ...edit, goalRevision: 1 }, now)).toThrow('está archivada');
  });

  it('lee metas de clientes anteriores con un solo día válido, y muestra el mes operativo con su meta', () => {
    const { state } = goalCommand(fixture(), {
      period: 'month',
      startsAt: sunday + 'T05:00:00Z',
      endsAt: addDays(sunday, 1) + 'T05:00:00Z',
      amount: 50000,
      cups: 10,
    });
    const { order: sold } = order(fixture());
    state.orders = [{ ...sold, status: 'paid', paidAt: at, businessDate: sunday }];
    expect(dashboardData(state, { from: sunday, to: sunday, shiftId: '' }).goals[0]).toMatchObject({
      from: sunday,
      to: sunday,
      actual: { amount: sold.total, cups: 1 },
    });
    expect(todayData(state, at, true).money).toMatchObject({
      month: sold.total,
      monthlyGoal: { amount: 50000, actual: sold.total },
    });
    expect(todayData(state, '2026-11-09T11:00:00Z', true).money?.monthlyGoal).toBeUndefined();
  });
});
