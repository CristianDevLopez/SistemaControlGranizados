import { expect, it } from 'vitest';
import { isFinalRejection, type OutboxEntry } from '../src/lib/db.ts';
import { cmd, admin } from './support/fixture.ts';
it('archiva el intento de Telegram que PostgreSQL rechazó, conservando el registro y sin bloquear la cola', () => {
  const command = cmd('v4', { action: 'configure', telegram: { enabled: false } }, admin);
  const entry = {
    id: command.id,
    command,
    optimistic: false,
    status: 'conflict',
    result: { id: command.id, status: 'conflict', code: '42501', message: 'permission denied for table job' },
  } as OutboxEntry;
  const original = structuredClone(entry);
  expect(isFinalRejection(entry)).toBe(true);
  expect(entry).toEqual(original);
  expect(
    isFinalRejection({ ...entry, result: { ...entry.result!, message: 'Otro error de permisos' } }),
  ).toBe(false);
  expect(isFinalRejection({ ...entry, command: cmd('open_bag', {}, admin) })).toBe(false);
});
