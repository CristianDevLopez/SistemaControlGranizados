import { expect, it } from 'vitest';
import { operationalHistory } from '../src/domain/operational-history.ts';
import { applyCommand, stockBalances } from '../src/domain/engine.ts';
import { fixture, cmd, cashier, admin, ids, NOW } from './support/fixture.ts';
it('reduce historial conservando idempotencia, saldos, reloj y versiones necesarias de la cola', () => {
  const command = cmd('create_order', {
    lines: [{ flavorId: ids.flavor, sizeId: fixture().sizes[0].id, quantity: 1 }],
  });
  const full = applyCommand(fixture(), command, cashier, NOW).state;
  full.settings[0].version = 3;
  full.parameters = [1, 2, 3].map((version) => ({
    id: crypto.randomUUID(),
    by: admin.id,
    at: NOW,
    kind: 'catalog',
    before: {},
    after: {},
    version,
  }));
  for (let i = 0; i < 1000; i++)
    full.audit.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      deviceId: ids.remote,
      by: admin.id,
      at: new Date(Date.parse('2026-10-01T00:00:00Z') + i * 1000).toISOString(),
      receivedAt: NOW,
      action: 'update_order',
      detail: 'Historial de edición',
    });
  const projected = operationalHistory(full, [command.id], [1]);
  expect(projected.parameters.map((row) => row.version)).toEqual([1, 3]);
  expect(projected.audit.some((row) => row.eventId === command.id)).toBe(true);
  expect(projected.audit.filter((row) => row.deviceId === ids.remote)).toHaveLength(1);
  expect(stockBalances(projected)).toEqual(stockBalances(full));
  const replay = applyCommand(projected, command, cashier, NOW);
  expect(replay.state.orders).toEqual(full.orders);
  expect(replay.result.message).toMatch(/ya registrada/);
  expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(full).length / 10);
});
