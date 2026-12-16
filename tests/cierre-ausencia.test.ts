import { expect, it } from 'vitest';
import { isShiftCashier, shiftOperatorId } from '../src/domain/access.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, fixture, ids, order, other, run } from './support/fixture.ts';

// Un admin cierra el turno de un cajero que no está. Solo ese admin maneja la caja desde ahí.

function withSale() {
  const state = fixture();
  state.settings[0].v4Enabled = true;
  return order(state).state;
}

const takeOver = (state: State, actor = admin, extra: Record<string, unknown> = {}) =>
  run(
    state,
    'v4',
    {
      action: 'absent_closing',
      shiftId: ids.shift,
      countedBy: 'Cajero de apoyo',
      notes: 'El cajero no volvió',
      ...extra,
    },
    actor,
  );

it('un admin toma el cierre de un turno con ventas y pausa las ventas', () => {
  const state = withSale();
  const taken = takeOver(state);
  expect(taken.result.message).toContain('Tomaste el cierre del turno');
  const shift = taken.state.shifts[0];
  expect(shift).toMatchObject({
    status: 'open',
    cashierId: ids.cashier,
    v4ClosingStarted: true,
    absentClosing: { by: admin.id, countedBy: 'Cajero de apoyo', notes: 'El cajero no volvió' },
  });
  expect(shiftOperatorId(shift)).toBe(admin.id);
  expect(isShiftCashier({ ...admin, online: true }, shift)).toBe(true);
  expect(isShiftCashier({ ...admin, online: false }, shift)).toBe(false);
  expect(isShiftCashier({ ...other, online: true }, shift)).toBe(false);
  expect(isShiftCashier(cashier, shift)).toBe(false);
});

it('el cajero ausente ya no puede vender en ese turno', () => {
  const taken = takeOver(withSale()).state;
  expect(() => order(taken)).toThrow();
});

it('solo un admin, en un turno ajeno, con motivo y una sola vez', () => {
  const state = withSale();
  expect(() => takeOver(state, cashier)).toThrow('Solo un administrador');
  expect(() => takeOver(state, admin, { notes: '' })).toThrow();
  expect(() => takeOver(state, admin, { countedBy: '' })).toThrow();
  const own = structuredClone(state);
  own.shifts[0].cashierId = admin.id;
  expect(() => takeOver(own)).toThrow('Es tu propio turno');
  const taken = takeOver(state).state;
  expect(() => takeOver(taken, other)).toThrow('ya se está cerrando en ausencia');
});

it('sin cierre en ausencia, el cajero del turno sigue a cargo', () => {
  const shift = fixture().shifts[0];
  expect(shiftOperatorId(shift)).toBe(ids.cashier);
});
