import { expect, test } from 'vitest';
import { fixture, ids, cashier, admin, other, cmd } from './support/fixture.ts';
import { applyCommand } from '../src/domain/engine.ts';
import {
  operatingDay,
  shiftBusinessDate,
  shiftExpiresAt,
  shiftExpired,
  recordBusinessDate,
} from '../src/domain/operating-day.ts';
import { dashboardData } from '../src/domain/dashboard.ts';
import { exportZip } from '../src/lib/export.ts';
import { strFromU8, unzipSync } from 'fflate';
import type { State, CommandType } from '../src/domain/types.ts';
function night() {
  const s = fixture();
  s.shifts[0].openedAt = '2026-11-30T20:00:00.000Z';
  s.shifts[0].requestedAt = s.shifts[0].openedAt;
  return s;
}
function run(s: State, type: CommandType, p: Record<string, unknown>, at: string, actor = cashier) {
  return applyCommand(s, cmd(type, p, actor, { at, configVersion: s.settings[0].version }), actor, at);
}
const line = { flavorId: ids.flavor, sizeId: '00000000-0000-4000-8000-000000000016', quantity: 1 };
test('el día operativo usa Colombia y el corte, incluidos fin de mes y año', () => {
  const s = fixture();
  expect(operatingDay(s.settings[0], '2026-11-30T15:00:00-05:00')).toBe('2026-11-30');
  expect(operatingDay(s.settings[0], '2026-12-01T02:00:00-05:00')).toBe('2026-11-30');
  expect(operatingDay(s.settings[0], '2026-12-01T07:00:00-05:00')).toBe('2026-12-01');
  expect(operatingDay(s.settings[0], '2027-01-01T05:59:59-05:00')).toBe('2026-12-31');
  expect(operatingDay(s.settings[0], '2027-01-01T06:00:00-05:00')).toBe('2027-01-01');
});
test('ventas nocturnas y pagos heredan el turno; noviembre conserva la madrugada y la hora real', () => {
  let s = night();
  for (const at of ['2026-11-30T23:00:00-05:00', '2026-12-01T01:00:00-05:00']) {
    const created = run(s, 'create_order', { lines: [line] }, new Date(at).toISOString());
    s = created.state;
    s = run(
      s,
      'pay',
      { orderId: created.result.referenceId, deliver: true },
      new Date(at).toISOString(),
    ).state;
  }
  expect(s.orders.every((o) => o.businessDate === '2026-11-30')).toBe(true);
  expect(s.payments.every((p) => p.businessDate === '2026-11-30')).toBe(true);
  expect(s.orders[1].paidAt).toBe('2026-12-01T06:00:00.000Z');
  const nov = dashboardData(s, { from: '2026-11-01', to: '2026-11-30', shiftId: '' });
  expect(nov.tickets).toBe(2);
  expect(nov.hours[1].tickets).toBe(1);
  expect(nov.series.at(-1)?.tickets).toBe(2);
  expect(dashboardData(s, { from: '2026-12-01', to: '2026-12-31', shiftId: '' }).tickets).toBe(0);
  const files = unzipSync(
    exportZip(
      { state: s, profiles: [], devices: [], exportedAt: '2026-12-01T14:00:00Z', schemaVersion: 6 },
      { from: '2026-11-01', to: '2026-11-30' },
    ),
  );
  expect(strFromU8(files['orders.csv'])).toContain('businessDate');
  expect(strFromU8(files['payments.csv'])).toContain('2026-11-30');
  expect(strFromU8(files['ventas_detalle.csv'])).toContain('2026-12-01T01:00:00-05:00');
});
test('después del corte bloquea pedidos nuevos, pero cobra los creados antes', () => {
  let s = night();
  const created = run(s, 'create_order', { lines: [line] }, '2026-12-01T10:50:00.000Z');
  s = created.state;
  expect(shiftExpired(s, s.shifts[0], '2026-12-01T10:59:59Z')).toBe(false);
  expect(shiftExpired(s, s.shifts[0], '2026-12-01T11:00:00Z')).toBe(true);
  expect(() => run(s, 'create_order', { lines: [line] }, '2026-12-01T11:01:00.000Z')).toThrow(/Ciérralo/);
  expect(() => run(s, 'taste', { flavorId: ids.flavor }, '2026-12-01T11:01:00.000Z')).toThrow(/Ciérralo/);
  s = run(s, 'pay', { orderId: created.result.referenceId, deliver: true }, '2026-12-01T11:10:00.000Z').state;
  expect(s.orders[0].status).toBe('paid');
  expect(s.payments[0].businessDate).toBe('2026-11-30');
});
test('el cambio de corte requiere otro admin, vigencia y conserva la fecha y vencimiento de turnos anteriores', () => {
  let s = night();
  s = run(s, 'create_order', { lines: [line] }, '2026-11-30T23:00:00.000Z').state;
  const expiry = shiftExpiresAt(s, s.shifts[0]);
  const proposal = run(
    s,
    'configure',
    { operatingCutoff: '07:00', operatingCutoffFrom: '2026-12-02' },
    '2026-12-01T13:00:00.000Z',
    admin,
  );
  expect(proposal.state.settings[0].operatingCutoffs).toBeUndefined();
  expect(() =>
    run(
      proposal.state,
      'resolve_change',
      { requestId: proposal.result.referenceId, approve: true },
      '2026-12-01T13:01:00.000Z',
      admin,
    ),
  ).toThrow();
  s = run(
    proposal.state,
    'resolve_change',
    { requestId: proposal.result.referenceId, approve: true },
    '2026-12-01T13:01:00.000Z',
    other,
  ).state;
  expect(shiftBusinessDate(s, s.shifts[0])).toBe('2026-11-30');
  expect(shiftExpiresAt(s, s.shifts[0])).toBe(expiry);
  expect(operatingDay(s.settings[0], '2026-12-01T06:30:00-05:00')).toBe('2026-12-01');
  expect(operatingDay(s.settings[0], '2026-12-02T06:30:00-05:00')).toBe('2026-12-01');
});
test('registros sin turno usan su fecha operativa, y la fecha persistida no se reinterpreta', () => {
  const s = night();
  expect(recordBusinessDate(s, { at: '2026-12-01T07:00:00Z' })).toBe('2026-11-30');
  expect(recordBusinessDate(s, { shiftId: ids.shift, at: '2026-12-01T16:00:00Z' })).toBe('2026-11-30');
  expect(recordBusinessDate(s, { businessDate: '2026-10-10', at: '2026-12-01T07:00:00Z' })).toBe(
    '2026-10-10',
  );
});

test('la apertura usa la hora de autorización y guarda su fecha y vencimiento una sola vez', () => {
  let s = night();
  s.shifts[0].status = 'closed';
  s.shifts[0].closedAt = '2026-12-01T10:00:00Z';
  const requestAt = '2026-12-01T10:50:00.000Z';
  const requested = applyCommand(
    s,
    cmd('request_shift', {}, cashier, {
      at: requestAt,
      shiftId: undefined,
      configVersion: s.settings[0].version,
    }),
    cashier,
    requestAt,
  );
  const shiftId = requested.result.referenceId!;
  expect(requested.state.shifts.find((x) => x.id === shiftId)?.businessDate).toBeUndefined();
  s = run(
    requested.state,
    'authorize_shift',
    { shiftId, base: 20000 },
    '2026-12-01T12:00:00.000Z',
    admin,
  ).state;
  const opened = s.shifts.find((x) => x.id === shiftId)!;
  expect(opened.requestedAt).toBe('2026-12-01T10:50:00.000Z');
  expect(opened.openedAt).toBe('2026-12-01T12:00:00.000Z');
  expect(opened.businessDate).toBe('2026-12-01');
  expect(opened.operationalCutoffMinutes).toBe(360);
  expect(Date.parse(opened.operationalExpiresAt!)).toBe(Date.parse('2026-12-02T11:00:00Z'));
  const legacy = night();
  legacy.shifts[0].status = 'requested';
  legacy.shifts[0].openedAt = undefined;
  legacy.shifts[0].businessDate = '2026-11-30';
  legacy.shifts[0].operationalExpiresAt = '2026-12-01T11:00:00Z';
  const authorized = run(
    legacy,
    'authorize_shift',
    { shiftId: ids.shift, base: 20000 },
    '2026-12-01T12:00:00.000Z',
    admin,
  );
  expect(authorized.state.shifts[0].businessDate).toBe('2026-12-01');
  expect(Date.parse(authorized.state.shifts[0].operationalExpiresAt!)).toBe(
    Date.parse('2026-12-02T11:00:00Z'),
  );
});
