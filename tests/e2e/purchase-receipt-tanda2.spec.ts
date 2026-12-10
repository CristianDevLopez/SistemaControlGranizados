import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { locationBalance, stockBalances } from '../../src/domain/engine.ts';
import type { State } from '../../src/domain/types.ts';
import { admin, ids, other } from '../support/fixture.ts';

const sandbox = 'http://127.0.0.1:5180';

async function snapshot(request: APIRequestContext): Promise<State> {
  const response = await request.get(sandbox + '/dexter/snapshot', {
    headers: {
      authorization: 'Bearer ' + admin.id,
      'x-device-id': admin.deviceId,
      'x-device-token': 'test-device-token',
    },
  });
  return (await response.json()).state;
}

async function login(page: Page, actor = admin) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page
    .getByLabel('Correo electrónico')
    .fill(actor.id === admin.id ? 'admin@test.invalid' : 'other@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

async function navigate(page: Page, label: string) {
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if ((page.viewportSize()?.width ?? 1280) <= 900) await menu.click();
  await page.getByRole('navigation').getByRole('button', { name: label, exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  await request.post(sandbox + '/reset', { data: { v4: true } });
});

test('B-11 a B-13: crea un proveedor, compra por categoría y el custodio confirma el pago', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(90000);
  const before = await snapshot(request);
  const packageId = 'package:' + before.sizes.find((size) => size.name === '12 oz')!.id;
  await login(page, other);
  await navigate(page, 'Compras y gastos');
  await page.getByRole('button', { name: 'Compra y envío', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Registrar compra y envío' });
  await expect(form.getByLabel('¿Qué fue?')).toHaveValue('purchase');
  await form.getByLabel('Categoría de compra').selectOption('Vasos y desechables');
  await form.getByLabel('Proveedor', { exact: true }).fill('Empaques de prueba');
  const create = form.getByRole('button', { name: 'Crear proveedor', exact: true });
  await create.focus();
  await create.press('Enter');
  const supplier = page.getByRole('dialog', { name: 'Crear proveedor', exact: true });
  await expect(supplier.getByLabel('Nombre del proveedor')).toHaveValue('Empaques de prueba');
  await supplier.getByLabel('Ciudad').selectOption('Tarazá');
  await supplier.getByLabel('Teléfono (opcional)').fill('+57 300 000');
  await supplier.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(supplier).toHaveCount(0);
  await expect(create).toBeFocused();
  await expect(form.getByLabel('Proveedor', { exact: true })).toHaveValue('Empaques de prueba');
  await form.getByLabel('Origen de la compra').selectOption('Tarazá');
  await expect(form.getByLabel('Ya está en el local')).toBeChecked();
  await form.getByLabel('¿Quién pagó?').selectOption('own');
  await expect(form.getByLabel('Cuenta que pagó').locator('option')).toHaveCount(1);
  await form.getByLabel('¿Quién pagó?').selectOption('other');
  await form.getByLabel('Cuenta que pagó').selectOption(ids.location);
  const type = form.getByRole('combobox', { name: 'Tipo de artículo', exact: true });
  await expect(type).toHaveValue('Paquetes de vasos');
  const line = form.getByRole('combobox', { name: 'Artículo', exact: true });
  await expect(line.locator('option[value^="sealed_bag:"]')).toHaveCount(0);
  await line.selectOption({ label: 'Paquetes de vasos de 12 oz' });
  await form.getByRole('button', { name: 'Agregar artículo', exact: true }).click();
  await expect(type.last()).toHaveValue('Paquetes de vasos');
  await form.getByRole('button', { name: 'Eliminar artículo', exact: true }).last().click();
  await form.getByRole('textbox', { name: 'Costo unitario' }).fill('10.500');
  await form.locator('input[type=file]').setInputFiles('public/dexter.jpg');
  await form.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(form).toHaveCount(0);
  const saved = await snapshot(request);
  const expense = saved.expenses.at(-1)!;
  expect(expense).toMatchObject({
    supplier: 'Empaques de prueba',
    supplierId: expect.any(String),
    payment: { status: 'pending_confirmation' },
  });
  expect(stockBalances(saved)[packageId]).toBe((stockBalances(before)[packageId] ?? 0) + 1);
  expect(locationBalance(saved, ids.location)).toBe(locationBalance(before, ids.location));

  await page.getByRole('button', { name: 'Logística', exact: true }).click();
  await page.getByText('Recepciones revisadas sin novedades', { exact: true }).click();
  const receiptLink = page.locator(`a[href="#purchases?compra=${expense.shipmentId}"]`);
  await receiptLink.focus();
  await receiptLink.press('Enter');
  const linkedPurchase = page.getByRole('region', { name: 'Compra asociada', exact: true });
  await expect(linkedPurchase.getByText('Empaques de prueba', { exact: false })).toBeVisible();
  await expect(linkedPurchase).toBeFocused();
  await linkedPurchase.getByRole('button', { name: 'Cerrar detalle', exact: true }).click();
  await expect(linkedPurchase).toHaveCount(0);
  await expect(receiptLink).toBeFocused();

  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const custodian = await context.newPage();
    await login(custodian);
    await navigate(custodian, 'Revisiones');
    await custodian.getByRole('button', { name: /^Para mí · [1-9]/ }).click();
    await expect(custodian.getByText(/Empaques de prueba.*Registró/)).toBeVisible();
    await expect(custodian.getByRole('button', { name: 'Ver foto', exact: true }).first()).toBeVisible();
    await custodian.getByRole('button', { name: 'Sí, lo pagué', exact: true }).click();
    await expect
      .poll(
        async () => (await snapshot(request)).expenses.find((row) => row.id === expense.id)?.payment?.status,
      )
      .toBe('paid');
    const paid = await snapshot(request);
    expect(paid.expenses.find((row) => row.id === expense.id)?.status).toBe('pending');
    expect(locationBalance(paid, ids.location)).toBe(locationBalance(before, ids.location) - 10500);
  } finally {
    await context.close();
  }
});
