import { expect, it } from 'vitest';
import { lossPreview, lossQuoteInput, lossQuoteReady } from '../src/domain/reported-loss.ts';
import { NOW, fixture, ids } from './support/fixture.ts';

const state = fixture();
const size = state.sizes[0].id;
const quantities = [undefined, '', '0', 2, '3', '-1', 'abc', 200000];
const options: Record<string, Record<string, unknown[]>> = {
  served: {
    sizeId: [undefined, '', size, 'otro'],
    flavorIds: [undefined, [], [ids.flavor], [ids.flavor, ids.plain], [ids.flavor, ids.plain, ids.flavor]],
    withCandy: [undefined, true],
  },
  open_bag: { flavorId: [undefined, '', ids.flavor, 'otro'], fraction: [undefined, '0.25', 0.5, '0.3'] },
  sealed_bag: { flavorId: [undefined, '', ids.flavor] },
  cups: { sizeId: [undefined, '', size] },
  candy: { presentationId: [undefined, 'otra'], candyMode: ['closed', 'loose'] },
  other: {
    what: [undefined, '', '   ', 'Vaso roto'],
    article: [undefined, '', 'cup:' + size, 'liquid:' + ids.flavor],
  },
  desconocido: { what: ['Algo'] },
};
function* combinations(fields: Record<string, unknown[]>): Generator<Record<string, unknown>> {
  const [first, ...rest] = Object.keys(fields);
  if (!first) return yield {};
  for (const value of fields[first])
    for (const tail of combinations(Object.fromEntries(rest.map((key) => [key, fields[key]]))))
      yield { [first]: value, ...tail };
}

it('la consulta de costo de una merma solo se omite cuando el servidor la rechazaría', () => {
  let ready = 0,
    total = 0;
  for (const [kind, fields] of Object.entries(options))
    for (const values of combinations({ ...fields, quantity: quantities })) {
      const { candyMode = 'closed', ...rest } = values as { candyMode?: string };
      const input = lossQuoteInput(rest, kind, candyMode);
      total++;
      if (lossQuoteReady(input)) {
        ready++;
        continue;
      }
      expect(() => lossPreview(state, input, NOW), JSON.stringify(input)).toThrow();
    }
  expect(total).toBeGreaterThan(600);
  expect(ready).toBeGreaterThan(50);
});

it('lo escrito en «¿Qué?» no cambia el costo, la foto obligatoria ni los costos pendientes', () => {
  for (const article of ['cup:' + size, 'liquid:' + ids.flavor])
    for (const quantity of [1, 3, 40]) {
      const written = { what: 'Se cayó la caneca del mostrador', article, quantity };
      const original = lossPreview(state, { ...written, kind: 'other', candyMode: 'closed' }, NOW);
      const quoted = lossPreview(state, lossQuoteInput(written, 'other', 'closed'), NOW);
      expect({
        estimatedCost: quoted.estimatedCost,
        costMissing: quoted.costMissing,
        photoRequired: quoted.photoRequired,
      }).toEqual({
        estimatedCost: original.estimatedCost,
        costMissing: original.costMissing,
        photoRequired: original.photoRequired,
      });
    }
  // Escribir más texto no cambia lo que se consulta.
  expect(lossQuoteInput({ what: 'V' }, 'other', 'closed')).toEqual(
    lossQuoteInput({ what: 'Vaso roto' }, 'other', 'closed'),
  );
  expect(lossQuoteInput({ what: '  ' }, 'other', 'closed')).not.toEqual(
    lossQuoteInput({ what: 'V' }, 'other', 'closed'),
  );
});

it('MR-23 ningún daño reportado lleva precio de venta: vale su costo de mercancía', () => {
  const previews = [
    lossPreview(state, { kind: 'served', sizeId: size, flavorIds: [ids.flavor] }, NOW),
    lossPreview(state, { kind: 'served', sizeId: size, flavorIds: [ids.flavor], keptCup: true }, NOW),
    lossPreview(state, { kind: 'open_bag', flavorId: ids.flavor, fraction: 0.5 }, NOW),
    lossPreview(state, { kind: 'sealed_bag', flavorId: ids.flavor, quantity: 2 }, NOW),
    lossPreview(state, { kind: 'cups', sizeId: size, quantity: 2 }, NOW),
    lossPreview(
      state,
      { kind: 'other', what: 'Falla de máquina', article: 'liquid:' + ids.plain, quantity: 80 },
      NOW,
    ),
  ];
  for (const preview of previews) {
    expect(preview).not.toHaveProperty('saleArticle');
    expect(preview).not.toHaveProperty('saleValue');
    expect(preview).not.toHaveProperty('saleBasis');
    expect(Object.keys(preview.components).length).toBeGreaterThan(0);
  }
});
