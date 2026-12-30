import { describe, expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { lossPreview, prepareReportedLoss } from '../src/domain/reported-loss.ts';
import type { State } from '../src/domain/types.ts';
import { cashier, cmd, fixture, ids } from './support/fixture.ts';

// AC-06 (decidido por Gallo el 29-dic): al reportar un daño la foto es obligatoria, pero hay casos en
// que no hay foto; entonces la nota es obligatoria. La hora aproximada de lo sucedido, siempre.

const at = '2027-01-04T22:00:00.000Z'; // 5 pm en Colombia
const sealedBag = (extra: Record<string, unknown> = {}) => ({
  kind: 'sealed_bag',
  flavorId: ids.flavor,
  quantity: 1,
  reasonType: 'Llegó dañado',
  occurredOn: '2027-01-04',
  occurredTime: '16:30',
  notes: '',
  ...extra,
});
const cups = (extra: Record<string, unknown> = {}) => ({
  ...sealedBag(),
  kind: 'cups',
  flavorId: undefined,
  sizeId: fixture().sizes[0].id,
  ...extra,
});
const report = (state: State, loss: Record<string, unknown>) =>
  applyCommand(state, cmd('report_damage', { loss }, cashier, { at }), cashier, at);

describe('AC-06 · foto o nota, y hora aproximada', () => {
  it('una pérdida grande sin foto se acepta con nota (antes exigía foto sí o sí)', () => {
    const state = fixture();
    // La bolsa sellada es de las que antes exigían foto.
    expect(lossPreview(state, sealedBag(), at).photoRequired).toBe(true);
    const loss = prepareReportedLoss(
      state,
      sealedBag({ notes: 'Se rompió y se botó antes de tomar la foto' }),
      at,
    );
    expect(loss).toMatchObject({
      notes: 'Se rompió y se botó antes de tomar la foto',
      evidenceId: undefined,
    });

    // Por el motor (como en el servidor) también queda pendiente de aprobar.
    const applied = report(state, sealedBag({ notes: 'El celular no tenía batería' }));
    expect(applied.result.status, applied.result.message).toBe('accepted');
    expect(applied.state.requests.at(-1)).toMatchObject({
      status: 'pending',
      reportedLoss: { notes: 'El celular no tenía batería' },
    });
  });

  it('sin foto y sin nota no se acepta, sea grande o pequeña', () => {
    const state = fixture();
    for (const loss of [sealedBag(), cups()])
      expect(() => prepareReportedLoss(state, loss, at)).toThrow('Escribe una nota si no adjuntas foto.');
    expect(() => report(state, cups())).toThrow('Escribe una nota si no adjuntas foto.');
  });

  it('solo texto cuenta como nota: un objeto, false, 0 o una lista no reemplazan la foto', () => {
    const state = fixture();
    for (const notes of [{}, false, 0, [], ['nota'], null])
      expect(() => prepareReportedLoss(state, sealedBag({ notes }), at), JSON.stringify(notes)).toThrow(
        'Escribe una nota si no adjuntas foto.',
      );
    expect(() => report(state, sealedBag({ notes: {} }))).toThrow('Escribe una nota si no adjuntas foto.');
    // Con foto, lo que no es texto se guarda como nota vacía (nunca «[object Object]»).
    expect(prepareReportedLoss(state, sealedBag({ notes: {}, evidenceId: ids.photo }), at).notes).toBe('');
  });

  it('con foto la nota es opcional (salvo el motivo Otro)', () => {
    const state = fixture();
    expect(prepareReportedLoss(state, sealedBag({ evidenceId: ids.photo }), at)).toMatchObject({
      evidenceId: ids.photo,
      notes: '',
    });
    expect(() => prepareReportedLoss(state, cups({ evidenceId: ids.photo, reasonType: 'Otro' }), at)).toThrow(
      'Escribe una nota para el motivo Otro.',
    );
  });

  it('la hora aproximada de lo sucedido es obligatoria y no puede ser futura', () => {
    const state = fixture();
    expect(() => prepareReportedLoss(state, cups({ evidenceId: ids.photo, occurredTime: '' }), at)).toThrow(
      'Indica una hora de Colombia entre 00:00 y 23:59.',
    );
    expect(() =>
      prepareReportedLoss(state, cups({ evidenceId: ids.photo, occurredTime: '17:30' }), at),
    ).toThrow('La hora de la pérdida no puede estar en el futuro.');
    expect(prepareReportedLoss(state, cups({ evidenceId: ids.photo }), at).occurredAt).toBe(
      '2027-01-04T21:30:00.000Z',
    );
  });
});
