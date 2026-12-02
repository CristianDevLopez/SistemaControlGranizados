import { expect, test } from 'vitest';
import { fieldValues } from '../src/lib/form-values.ts';
test('campos tardíos reciben valores al mostrar y enviar sin perder lo ingresado', () => {
  const fields = [
    { name: 'shipmentIds', type: 'multiselect' },
    { name: 'enabled', type: 'checkbox' },
    { name: 'nature' },
    { name: 'amount' },
  ];
  const entered = { amount: 20000 };
  expect(fieldValues(fields, entered)).toEqual({
    shipmentIds: [],
    enabled: false,
    nature: '',
    amount: 20000,
  });
  expect(entered).toEqual({ amount: 20000 });
  expect(fieldValues(fields, { shipmentIds: ['a'], enabled: false, nature: 'Costo', amount: 0 })).toEqual({
    shipmentIds: ['a'],
    enabled: false,
    nature: 'Costo',
    amount: 0,
  });
});
