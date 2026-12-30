import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { admin, cashier, cmd, ids } from '../support/fixture.ts';
import { businessDay } from '../../src/domain/dashboard.ts';
import type { Command } from '../../src/domain/types.ts';

async function login(page: Page, email = 'admin@test.invalid') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
async function nav(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) <= 900) {
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name: 'Ventas', exact: true }).click();
}
const api = 'http://127.0.0.1:5180/dexter';
function deviceHeaders(actor = cashier) {
  return {
    authorization: `Bearer ${actor.id}`,
    'x-device-id': actor.deviceId,
    'x-device-token': 'test-device-token',
  };
}
async function send(request: APIRequestContext, command: Command, actor = cashier) {
  const response = await request.post(`${api}/commands`, {
    headers: deviceHeaders(actor),
    data: { commands: [command] },
  });
  const body = await response.json();
  expect(body.results?.[0]?.status, JSON.stringify(body)).toBe('accepted');
  return body.results[0].referenceId as string;
}
async function seedSale(request: APIRequestContext, method: 'cash' | 'transfer' = 'cash') {
  const snapshot = await (await request.get(`${api}/snapshot`, { headers: deviceHeaders() })).json();
  const extra = {
    at: new Date().toISOString(),
    branchId: snapshot.branch.id,
    configVersion: snapshot.state.settings[0].version,
  };
  const orderId = await send(
    request,
    cmd(
      'create_order',
      {
        lines: [{ flavorId: ids.flavor, sizeId: snapshot.state.sizes[0].id, quantity: 2 }],
      },
      cashier,
      extra,
    ),
  );
  await send(
    request,
    cmd(
      'pay',
      {
        orderId,
        deliver: true,
        method,
        ...(method === 'transfer' ? { accountId: ids.location } : {}),
      },
      cashier,
      extra,
    ),
  );
  return { orderId, extra };
}
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset');
});

test('dashboard muestra ventas reales, filtra por fechas y turno y exporta los mismos resultados', async ({
  page,
  request,
}, testInfo) => {
  await seedSale(request);
  await login(page);
  await nav(page);
  const kpis = page.locator('.dashboard-kpis');
  await expect(kpis.locator('.stat').filter({ hasText: 'Ventas netas' })).toContainText('28.000');
  await expect(kpis.locator('.stat').filter({ hasText: 'Tickets cobrados' }).locator('strong')).toHaveText(
    '1',
  );
  await expect(kpis.locator('.stat').filter({ hasText: 'Unidades vendidas' }).locator('strong')).toHaveText(
    '2',
  );
  await expect(page.locator('.dashboard-product')).toContainText('Sabor de prueba con licor');
  await page
    .getByRole('group', { name: 'Periodos rápidos' })
    .getByRole('button', { name: 'Hoy', exact: true })
    .click();
  await expect(page.getByLabel('Desde', { exact: true })).toHaveValue(businessDay());
  await page.getByLabel('Turno', { exact: true }).selectOption(ids.shift);
  await expect(kpis).toContainText('28.000');
  await page.getByRole('button', { name: 'Ver tabla de datos', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Ventas por día', exact: true })).toContainText('28.000');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar ventas', exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain('dexter-dashboard');
  const contents = await readFile((await download.path())!, 'utf8');
  expect(contents).toContain('28000');
  expect(contents).toContain('Sabor de prueba con licor');
  await page.getByLabel('Turno', { exact: true }).selectOption('');
  await page.getByRole('button', { name: 'Este mes', exact: true }).click();
  await page.getByRole('button', { name: 'Ocultar tabla', exact: true }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('dashboard.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByLabel('Mes', { exact: true }).fill('2025-02');
  await expect(page.getByLabel('Desde', { exact: true })).toHaveValue('2025-02-01');
  await expect(page.getByLabel('Hasta', { exact: true })).toHaveValue('2025-02-28');
  await expect(kpis.locator('.stat').filter({ hasText: 'Ventas netas' }).locator('strong')).toHaveText(
    /\$\s?0/,
  );
  await expect(page.getByRole('status').filter({ hasText: 'No hay ventas cobradas' })).toBeVisible();
  await page.getByLabel('Desde', { exact: true }).fill('2025-03-01');
  await expect(page.getByRole('alert')).toContainText('La fecha inicial');
  await expect(page.getByRole('button', { name: 'Exportar ventas', exact: true })).toBeDisabled();
});

test('los roles de operación no tienen acceso al dashboard', async ({ page }) => {
  await login(page, 'caja@test.invalid');
  if ((page.viewportSize()?.width ?? 1280) <= 900)
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Ventas', exact: true })).toHaveCount(
    0,
  );
});

test('el dashboard descuenta efectivo y transferencias cuando se aprueba la anulación', async ({
  page,
  request,
}) => {
  const cash = await seedSale(request);
  const transfer = await seedSale(request, 'transfer');
  const requests = [];
  for (const sale of [cash, transfer]) {
    requests.push(
      await send(
        request,
        cmd(
          'request_void',
          {
            orderId: sale.orderId,
            voidReason: 'Se registró dos veces',
            notes: 'Venta digitada por error',
            evidenceId: ids.photo,
          },
          cashier,
          sale.extra,
        ),
      ),
    );
  }

  await login(page);
  await nav(page);
  const rows = page.locator('.dashboard-finance-row');
  const cashRow = rows.filter({ hasText: 'Efectivo' }).locator('strong');
  const accountRow = rows.filter({ hasText: 'Cuenta de prueba' });
  await expect(cashRow).toContainText('28.000');
  await expect(accountRow).toContainText('28.000');

  for (const requestId of requests) {
    await send(request, cmd('resolve_request', { requestId, approve: true }, admin, cash.extra), admin);
  }
  await page.reload();
  if (!(await cashRow.isVisible())) await nav(page);
  await expect(cashRow).toHaveText(/\$\s?0/);
  await expect(accountRow).toHaveCount(0);
  await expect(rows.filter({ hasText: 'Devoluciones realizadas' }).locator('strong')).toHaveText(/\$\s?0/);
});

test('el administrador retira la anulación que pidió y queda tachada como «Retirada»', async ({
  page,
  request,
}) => {
  const sale = await seedSale(request);
  await send(
    request,
    cmd(
      'request_void',
      {
        orderId: sale.orderId,
        voidReason: 'Error en el pedido',
        notes: 'Anulación pedida por error',
        evidenceId: ids.photo,
      },
      admin,
      sale.extra,
    ),
    admin,
  );
  await login(page);
  if ((page.viewportSize()?.width ?? 1280) <= 900) {
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  // Para el administrador, Solicitudes se llama «Revisiones» (con el número de pendientes).
  await page
    .getByRole('navigation')
    .getByRole('button', { name: /^Revisiones/ })
    .click();
  // Entra a «Para mí»: su propia solicitud está en «Esperando a otros», y desde ahí la puede retirar.
  const waiting = page.locator('article').filter({ hasText: 'Le toca a' }).filter({ hasText: 'Anulación' });
  await expect(waiting).toHaveCount(1);
  await waiting.getByRole('button', { name: 'Retirar', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Retirar solicitud', exact: true }).click();
  await expect(page.getByText('Solicitud retirada. Si te equivocaste, pide la correcta.')).toBeVisible();
  await expect(waiting).toHaveCount(0);
  // En «Caja» sale de las pendientes y en «Todas» queda tachada como «Retirada».
  await page.getByRole('button', { name: /^Caja · / }).click();
  const card = page.locator('.request-card').filter({ hasText: 'Anulación pedida por error' });
  await expect(card).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Estado de la solicitud' }).selectOption('all');
  await expect(card).toHaveClass(/withdrawn/);
  await expect(card).toContainText('Retirada');
  await expect(card.getByRole('button', { name: 'Retirar', exact: true })).toHaveCount(0);
});
