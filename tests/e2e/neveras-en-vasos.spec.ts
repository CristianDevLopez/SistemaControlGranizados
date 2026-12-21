import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { admin, cmd, ids } from '../support/fixture.ts';
import type { Actor, CommandType, State } from '../../src/domain/types.ts';

// Revisión de Cristian al PR #60: los mismos pasos que hizo en la app.
const server = 'http://127.0.0.1:5180';
const gateway = server + '/dexter';
const headers = (actor: Actor) => ({
  authorization: 'Bearer ' + actor.id,
  'x-device-id': actor.deviceId,
  'x-device-token': 'test-device-token',
});

async function snapshot(request: APIRequestContext): Promise<{ state: State; branch: { id: string } }> {
  return (await request.get(gateway + '/snapshot', { headers: headers(admin) })).json();
}
async function execute(request: APIRequestContext, type: CommandType, payload: Record<string, unknown>) {
  const { state, branch } = await snapshot(request);
  const command = cmd(type, payload, admin, {
    at: new Date().toISOString(),
    branchId: branch.id,
    configVersion: state.settings[0].version,
  });
  const r = await (
    await request.post(gateway + '/commands', { headers: headers(admin), data: { commands: [command] } })
  ).json();
  expect(r.results[0].status, JSON.stringify(r)).toBe('accepted');
  return r.results[0].referenceId as string;
}
async function login(page: Page, email = 'admin@test.invalid') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
async function nav(page: Page, name: string) {
  const mobile = (page.viewportSize()?.width ?? 1280) <= 900;
  if (mobile) {
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
  // En celular el menú tarda 0,2 s en salir; un toque antes de que termine puede quedarse en él.
  if (mobile) await expect(page.locator('.sidebar')).not.toBeInViewport();
}

/** Deja un insumo «Neveras» repetido, como quedó en los datos reales. */
async function repeatedSupply(request: APIRequestContext) {
  const id = await execute(request, 'v4', {
    action: 'register_article',
    category: 'Insumos',
    name: 'Servilletas de prueba',
    contents: 1,
    cost: 11000,
  });
  return {
    id,
    rename: async () =>
      expect((await request.post(server + '/test/supply-name', { data: { id, name: 'Neveras' } })).ok()).toBe(
        true,
      ),
  };
}

test.beforeEach(async ({ request }) => {
  await request.post(server + '/reset', { data: { v4: true } });
});

test('casos 1 y 3: el insumo repetido solo sale en su línea y no se puede registrar «Neveras de 3 litros»', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const supply = await repeatedSupply(request);
  const supplier = 'Surtiplásticos de prueba';
  await execute(request, 'create_shipment', {
    from: 'Medellín',
    paidWith: 'treasury',
    locationId: ids.location,
    supplier,
    items: [{ article: supply.id, quantity: 4, unitCost: 11000 }],
  });
  await supply.rename();

  await login(page);
  await nav(page, 'Compras y gastos');
  await page
    .getByRole('row', { name: new RegExp(supplier) })
    .getByRole('button', { name: 'Corregir', exact: true })
    .click();
  const correction = page.getByRole('dialog', { name: 'Corregir compra' });
  const lines = correction.getByRole('combobox', { name: 'Artículo', exact: true });
  const repeatedOption = (line: number) => lines.nth(line).locator(`option[value="${supply.id}"]`);
  await expect(lines.first()).toHaveValue(supply.id);
  await expect(repeatedOption(0)).toHaveText('Neveras · insumo repetido, no usar');
  // La línea pasa a la nevera de verdad: el repetido deja de ofrecerse.
  await lines.first().selectOption('nevera');
  await expect(lines.first().locator('option:checked')).toHaveText('Neveras de 3 litros');
  await expect(repeatedOption(0)).toHaveCount(0);
  // Una línea nueva tampoco lo ofrece.
  await correction.getByRole('button', { name: 'Agregar artículo' }).click();
  await expect(lines).toHaveCount(2);
  await expect(repeatedOption(1)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(correction).toHaveCount(0);

  await page.getByRole('button', { name: 'Compra y envío', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Registrar compra y envío' });
  await form.getByRole('button', { name: 'Registrar artículo nuevo', exact: true }).click();
  const article = page.getByRole('dialog', { name: 'Artículo nuevo para compra' });
  await article.getByLabel('Nombre del artículo').fill('Neveras de 3 litros');
  await article.getByLabel('Categoría').selectOption('Insumos');
  await article.getByLabel('Contenido del paquete').fill('1');
  await article.getByLabel('Costo del paquete').fill('11.000');
  await article.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(
    article.getByText('Ya existe un artículo llamado Neveras de 3 litros. Usa ese.'),
  ).toBeVisible();
  const catalog = (await snapshot(request)).state.settings[0].v5?.supplyCatalog ?? [];
  expect(catalog.map((item) => item.name)).toEqual(['Neveras']);
});

test('caso 2: el arqueo global no pide el insumo repetido en cero, sí la nevera', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const supply = await repeatedSupply(request);
  await supply.rename();
  await execute(request, 'start_audit', { shiftId: ids.shift, mode: 'full', global: true });
  await login(page, 'caja@test.invalid');
  await nav(page, 'Mi turno');
  await page.getByRole('button', { name: 'Contar arqueo global', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Arqueo global a ciegas' })).toBeVisible();
  await expect(dialog.getByLabel(/^Neveras \(unidades\)/)).toBeVisible();
  await expect(dialog.getByLabel(/^Neveras \(paquetes\)/)).toHaveCount(0);
});
