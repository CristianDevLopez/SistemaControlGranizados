import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { admin, other, cmd, ids } from '../support/fixture.ts';
import { COOLER_SIZE_ID } from '../../src/domain/initial.ts';
import type { CommandType } from '../../src/domain/types.ts';
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true } });
});
test('abrir líquido exige nivel previo y conserva el dato en el servidor', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('button', { name: 'Abrir bolsa de líquido', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Sabor', { exact: false }).selectOption(ids.flavor);
  await dialog.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('¿Cómo está el tanque antes de echarla?', { exact: false })).toHaveValue('');
  await dialog
    .getByLabel('¿Cómo está el tanque antes de echarla?', { exact: false })
    .selectOption('below_minimum');
  await dialog.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => {
      const snapshot = await (await request.get(gateway + '/snapshot', { headers })).json();
      return snapshot.state.bags.at(-1);
    })
    .toMatchObject({
      flavorId: ids.flavor,
      levelBefore: 'below_minimum',
      source: 'manual',
    });
});

async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor = admin,
) {
  const s = await (await request.get(gateway + '/snapshot', { headers })).json();
  const command = cmd(type, payload, actor, {
    at: new Date().toISOString(),
    branchId: s.branch.id,
    configVersion: s.state.settings[0].version,
  });
  const body = await (
    await request.post(gateway + '/commands', {
      headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
      data: { commands: [command] },
    })
  ).json();
  expect(body.results[0].status, JSON.stringify(body)).toBe('accepted');
  return body.results[0];
}
async function login(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
async function nav(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
test('carga la receta de nevera con 101 oz y propone todos los valores sin aplicarlos', async ({
  page,
  request,
}) => {
  const proposal = await execute(request, 'save_size', {
    id: COOLER_SIZE_ID,
    ounces: 101,
    cups: 1,
    beers: 2,
    active: true,
    alcoholPrice: 99000,
    plainPrice: 64000,
  });
  await execute(request, 'resolve_change', { requestId: proposal.referenceId, approve: true }, other);
  await login(page);
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Dulces por vaso', exact: true }).click();
  await page.getByRole('button', { name: 'Cargar valores solicitados', exact: true }).click();
  for (const [candy, amount] of [
    ['Minichicles', '6'],
    ['Gusanitos', '12'],
    ['Cintas', '6'],
    ['Bombones', '6'],
  ]) {
    await expect(
      page.getByRole('spinbutton', { name: 'Nevera 3 litros · ' + candy, exact: true }),
    ).toHaveValue(amount);
  }
  await expect(page.getByRole('spinbutton', { name: '24 oz · Minichicles', exact: true })).toHaveValue('2');
  await page.getByRole('button', { name: 'Proponer tabla de recetas', exact: true }).click();
  await expect
    .poll(async () => {
      const s = await (await request.get(gateway + '/snapshot', { headers })).json();
      return s.state.requests.find((r: any) => r.change?.command.payload.action === 'recipe_matrix')?.status;
    })
    .toBe('pending');
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión', { exact: true })
    .getByRole('button', { name: /Otros admins/ })
    .click();
  const card = page
    .locator('.request-card')
    .filter({ has: page.getByRole('heading', { name: 'Dulces por vaso', exact: true }) });
  await expect(card).toContainText('Nevera 3 litros');
  await expect(card).not.toContainText(COOLER_SIZE_ID);
  await expect(card.getByRole('button', { name: 'Aprobar', exact: true })).toHaveCount(0);
});
test('la revisión de un gasto muestra proveedor, clasificación y motivo sin identificadores internos', async ({
  page,
  request,
}) => {
  const shipment = await execute(request, 'create_shipment', {
    from: 'Medellín',
    supplier: 'Frolix de prueba',
    items: [{ article: 'coronita', quantity: 2, unitCost: 3000 }],
    notes: 'Compra de prueba',
  });
  const expense = await execute(request, 'expense', {
    source: 'personal',
    supplier: 'Claudia de prueba',
    category: 'Aseo',
    amount: 380000,
    notes: 'Gasto original de prueba',
  });
  await execute(request, 'v4', {
    action: 'reclassify_expense',
    expenseId: expense.referenceId,
    category: 'Comisión de compra',
    shipmentIds: [shipment.referenceId],
    notes: 'Comisión comprobada con su compra',
  });
  await login(page);
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión', { exact: true })
    .getByRole('button', { name: /Otros admins/ })
    .click();
  const card = page
    .locator('.request-card')
    .filter({ has: page.getByRole('heading', { name: 'Corrección de gasto', exact: true }) });
  await expect(card).toContainText('Frolix de prueba');
  await expect(card).toContainText('Compras y envíos vinculados');
  await expect(card).toContainText('Comisión comprobada con su compra');
  await expect(card).not.toContainText(shipment.referenceId);
  await expect(card).not.toContainText('shipmentIds');
});

for (const linked of [false, true]) {
  test(`gasto con campos tardíos se guarda ${linked ? 'con' : 'sin'} compra vinculada`, async ({
    page,
    request,
  }) => {
    await execute(request, 'v4', {
      action: 'purchase_configure',
      section: 'supplier',
      newId: crypto.randomUUID(),
      name: 'Proveedor prueba dinámica',
      city: 'Tarazá',
      categories: ['Otros', 'Comisión de compra'],
      active: true,
    });
    const shipment = await execute(request, 'create_shipment', {
      from: 'Medellín',
      supplier: 'Compra para gasto',
      items: [{ article: 'coronita', quantity: 1, unitCost: 3000 }],
      notes: 'Prueba de formulario',
    });
    await login(page);
    await nav(page, 'Compras y gastos');
    await page.getByRole('button', { name: 'Registrar gasto', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('¿Quién pagó?', { exact: false }).selectOption('own');
    await dialog.getByLabel('Cuenta que pagó', { exact: false }).selectOption(ids.location);
    const category = dialog.getByLabel('Categoría', { exact: false });
    await category.selectOption('Otros');
    const shipmentOption = dialog.getByRole('checkbox', { name: /Compra para gasto/ });
    await expect(shipmentOption).toHaveCount(0);
    if (linked) {
      await category.selectOption('Comisión de compra');
      await shipmentOption.check();
    } else {
      await dialog.getByLabel('Costo o gasto', { exact: false }).selectOption('Gasto');
      await dialog.getByLabel('Fijo o variable', { exact: false }).selectOption('Variable');
    }
    await dialog.getByLabel('Monto pagado', { exact: false }).fill('12.000');
    await dialog.getByLabel('Proveedor', { exact: false }).fill('Proveedor prueba dinámica');
    await dialog.getByLabel('Qué se compró', { exact: false }).fill('Servicio de apoyo para el turno');
    await dialog
      .getByLabel('Nota (obligatoria si no hay foto)', { exact: false })
      .fill('Gasto para comprobar campos dinámicos');
    await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(async () => {
        const s = await (await request.get(gateway + '/snapshot', { headers })).json();
        const expense = s.state.expenses.find((e: any) => e.supplier === 'Proveedor prueba dinámica');
        return expense && { amount: expense.amount, shipmentIds: expense.shipmentIds ?? [] };
      })
      .toEqual({ amount: 12000, shipmentIds: linked ? [shipment.referenceId] : [] });
  });
}
