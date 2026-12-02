import { applyCommand } from '../src/domain/engine.ts';
import { expect, it } from 'vitest';
import { salesDetail, colombiaDate } from '../src/lib/v4-export.ts';
import { fixture, order, run, ids, cmd, cashier } from './support/fixture.ts';
it('exporta un vaso por fila, reparte adiciones y conserva el total exacto del pedido', () => {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  const created = order(s, 3);
  s = created.state;
  s = run(s, 'update_order', {
    orderId: created.order.id,
    lines: s.orders[0].lines,
    additions: [{ id: 'cintas', quantity: 1 }],
  }).state;
  s = run(s, 'pay', { orderId: created.order.id, deliver: true }).state;
  const rows = salesDetail(s);
  expect(rows).toHaveLength(3);
  expect(rows.reduce((n, r) => n + r.precio_cobrado, 0)).toBe(s.orders[0].total);
  expect(rows.map((r) => r.adiciones_asignadas)).toEqual([167, 167, 166]);
  expect(rows[0].costos_historicos_faltantes).toBe(true);
});
it('el rango usa el día del turno aunque el cobro ocurra después de medianoche', () => {
  let s = fixture();
  s.shifts[0].openedAt = '2026-11-27T20:00:00Z';
  s.shifts[0].requestedAt = s.shifts[0].openedAt;
  const at = '2026-11-28T04:00:00.000Z';
  const created = applyCommand(
    s,
    cmd('create_order', { lines: [{ flavorId: ids.flavor, sizeId: s.sizes[0].id, quantity: 1 }] }, cashier, {
      at,
    }),
    cashier,
    at,
  );
  const paidAt = '2026-11-28T07:00:00.000Z';
  s = applyCommand(
    created.state,
    cmd('pay', { orderId: created.result.referenceId, deliver: true }, cashier, { at: paidAt }),
    cashier,
    paidAt,
  ).state;
  expect(salesDetail(s, { from: '2026-11-27', to: '2026-11-27' })).toHaveLength(1);
  expect(salesDetail(s, { from: '2026-11-28', to: '2026-11-28' })).toHaveLength(0);
  expect(colombiaDate(s.orders[0].paidAt!)).toBe('2026-11-28T02:00:00-05:00');
  expect(salesDetail(s)[0].businessDate).toBe('2026-11-27');
});
