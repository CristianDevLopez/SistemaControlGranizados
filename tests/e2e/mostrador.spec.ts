import { signInCashierOffline, signInCashierWithPin } from '../support/offline-terminal.ts';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { CommandType, Snapshot } from '../../src/domain/types.ts';
import { cashier, cmd, ids } from '../support/fixture.ts';
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset');
});
async function enter(page: Page, admin = false) {
  await page.goto('/');
  if (admin) {
    await page.getByRole('button', { name: 'Administrador', exact: true }).click();
    await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
    await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  } else {
    await signInCashierWithPin(page);
    return;
  }
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
async function nav(page: Page, name: string) {
  await expect(page.locator('.app-shell')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
async function cashierCommands(request: APIRequestContext) {
  const gateway = 'http://127.0.0.1:5180/dexter';
  const headers = {
    authorization: `Bearer ${cashier.id}`,
    'x-device-id': cashier.deviceId,
    'x-device-token': 'test-device-token',
  };
  const response = await request.get(`${gateway}/snapshot`, { headers });
  const snapshot: Snapshot = await response.json();
  const send = async (type: CommandType, payload: Record<string, unknown>) => {
    const response = await request.post(`${gateway}/commands`, {
      headers,
      data: {
        commands: [
          cmd(type, payload, cashier, {
            at: new Date().toISOString(),
            branchId: snapshot.branch?.id,
            configVersion: snapshot.state.settings[0].version,
          }),
        ],
      },
    });
    const result = (await response.json()).results[0];
    expect(result).toMatchObject({ status: 'accepted', referenceId: expect.any(String) });
    return result.referenceId;
  };
  return { state: snapshot.state, send };
}
async function seedTasting(request: APIRequestContext, withProduct = false) {
  const { state, send } = await cashierCommands(request);
  const orderId = withProduct
    ? await send('create_order', {
        lines: [{ flavorId: ids.flavor, sizeId: state.sizes[0].id, quantity: 1 }],
      })
    : undefined;
  await send('taste', { orderId, flavorId: ids.flavor });
}
async function openSeededOrder(page: Page) {
  await page.getByRole('button', { name: 'Ver pedidos abiertos', exact: true }).click();
  await page.locator('.open-order-picker').getByRole('button', { name: /#/ }).click();
}
test('conserva el nombre editado al agregar, quitar productos y adiciones y sincronizar', async ({
  page,
  context,
}) => {
  await enter(page);
  await nav(page, 'Mostrador');
  const name = page.getByLabel('Nombre del pedido (opcional)');
  await name.fill('María');
  await page.locator('.flavor-card').first().click();
  await expect(page.getByRole('heading', { name: / · María$/ })).toBeVisible();
  await name.fill('María González');
  await page.locator('.flavor-card').first().click();
  await expect(page.getByRole('heading', { name: / · María González$/ })).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue('María González');
  await name.fill('María Pérez');
  await page.getByRole('button', { name: 'Disminuir cantidad', exact: true }).click();
  await expect(page.getByRole('heading', { name: / · María Pérez$/ })).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue('María Pérez');
  await page.locator('.candy-additions summary').click();
  await name.fill('María López');
  await page.getByRole('button', { name: 'Agregar Cintas', exact: true }).click();
  await expect(page.getByRole('heading', { name: / · María López$/ })).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue('María López');
  await context.setOffline(true);
  await expect(
    page.getByText('El pedido compartido queda en consulta hasta recuperar la conexión.'),
  ).toBeVisible();
  await expect(name).toHaveCount(0);
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  await page.reload();
  await expect(name).toHaveValue('María López');
});

async function serverOrders(request: APIRequestContext) {
  const response = await request.get('http://127.0.0.1:5180/dexter/snapshot', {
    headers: {
      authorization: `Bearer ${ids.admin}`,
      'x-device-id': ids.remote,
      'x-device-token': 'test-device-token',
    },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).state.orders as {
    status: string;
    cashHandoff?: string;
    customerName?: string;
  }[];
}

test('guarda el nombre escrito sin Enter al abrir otro pedido, cambiar de pantalla y cobrar', async ({
  page,
  request,
}) => {
  await enter(page);
  await nav(page, 'Mostrador');
  const name = page.getByLabel('Nombre del pedido (opcional)');
  const picker = page.locator('.open-order-picker');
  const openOrders = page.getByRole('button', { name: 'Ver pedidos abiertos', exact: true });
  await page.locator('.flavor-card').first().click();
  await expect(page.getByRole('heading', { name: /^Pedido #/ })).toBeVisible();
  await name.fill('Ana');
  await page.getByRole('button', { name: 'Guardar y abrir otro pedido', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await openOrders.click();
  await expect(picker).toContainText('· Ana');
  await picker.getByRole('button', { name: /Ana/ }).click();
  await expect(page.getByRole('heading', { name: / · Ana$/ })).toBeVisible();
  await name.fill('Ana María');
  await openOrders.click();
  await picker.getByRole('button', { name: 'Nuevo pedido', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await openOrders.click();
  await expect(picker).toContainText('· Ana María');
  await picker.getByRole('button', { name: /Ana María/ }).click();
  await expect(page.getByRole('heading', { name: / · Ana María$/ })).toBeVisible();
  await name.fill('Ana Gómez');
  await nav(page, 'Pedidos');
  await nav(page, 'Mostrador');
  await expect(page.getByRole('heading', { name: / · Ana Gómez$/ })).toBeVisible();
  await name.fill('Luis');
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  const paid = (await serverOrders(request)).filter((order) => order.status === 'paid');
  expect(paid.map((order) => order.customerName)).toEqual(['Luis']);
});

test('guarda el nombre escrito sin Enter al enviar el pedido a caja', async ({ page, request }) => {
  await enter(page, true);
  await nav(page, 'Mostrador');
  await page.locator('.flavor-card').first().click();
  await expect(page.getByRole('heading', { name: /^Pedido #/ })).toBeVisible();
  await page.getByLabel('Nombre del pedido (opcional)').fill('Pedro');
  await page.getByRole('button', { name: 'Enviar a caja', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  const sent = (await serverOrders(request)).filter((order) => order.cashHandoff === 'sent');
  expect(sent.map((order) => order.customerName)).toEqual(['Pedro']);
});

test('el administrador consulta exportación y avisos desde Configuración', async ({ page }) => {
  await enter(page, true);
  let historyRequests = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/dexter/history'))
      historyRequests++;
  });
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Registros', exact: true }).click();
  await page.getByRole('button', { name: 'Exportación', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar información', exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/^dexter-exportacion-.*\.zip$/);
  expect(historyRequests).toBe(0);

  const history = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/dexter/history'),
  );
  await page.getByRole('button', { name: 'Auditoría', exact: true }).click();
  expect((await history).ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Avisos a administradores' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Rastro de auditoría' })).toBeVisible();
});

test('el administrador consulta aperturas y mantiene el historial de turnos', async ({ page, request }) => {
  const { state, send } = await cashierCommands(request);
  await send('open_bag', { flavorId: ids.flavor, ounces: 6 });
  const orderId = await send('create_order', {
    lines: [{ flavorId: ids.flavor, sizeId: state.sizes[0].id, quantity: 1 }],
  });
  await send('pay', { orderId, deliver: true });
  await enter(page, true);
  await nav(page, 'Inventario');
  await expect(page.getByRole('heading', { name: 'Lo que no cuadra', exact: true })).toHaveCount(0);
  await expect(
    page
      .getByRole('navigation', { includeHidden: true })
      .getByRole('button', { name: 'Revisiones', includeHidden: true }),
  ).toBeAttached();
  await expect(page.getByRole('button', { name: 'Registrar inventario inicial' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Marcar agotada' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Aperturas', exact: true }).click();
  const openings = page
    .locator('.panel')
    .filter({ has: page.getByRole('heading', { name: 'Aperturas y anulaciones', exact: true }) });
  await expect(
    openings
      .locator('.opening-history-row')
      .getByText('Bolsa de líquido · Sabor de prueba con licor', { exact: true }),
  ).toBeVisible();

  await nav(page, 'Hoy');
  await expect(page.getByRole('heading', { name: 'Día operativo', exact: true })).toBeVisible();
  const cups = page.locator('.stat').filter({ hasText: 'Vasos vendidos hoy' });
  await expect(cups.getByText('1', { exact: true })).toBeVisible();
  await expect(page.getByText('Bolsa de líquido · Sabor de prueba con licor', { exact: false })).toHaveCount(
    0,
  );
  await expect(page.getByRole('columnheader', { name: 'Ayer al cierre' })).toHaveCount(0);
  await nav(page, 'Turnos');
  await expect(page.getByRole('columnheader', { name: 'Ayer al cierre' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Vasos sueltos · 12 oz' })).toContainText('-1');
});

test('la caja avisa cuando se acaban los vasos y registra un paquete en un toque', async ({
  page,
  request,
}) => {
  await enter(page);
  const before = await cashierCommands(request);
  const size = before.state.sizes.find((item) => item.active)!;
  const open = page.getByRole('button', { name: 'Abrí 1 paquete de ' + size.name, exact: true });
  await expect(open).toBeVisible();
  await expect(page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' })).toBeEnabled();
  await open.click();
  await expect(open).toHaveCount(0);
  await expect
    .poll(async () => (await cashierCommands(request)).state.packages.length)
    .toBe(before.state.packages.length + 1);
  const after = await cashierCommands(request);
  expect(after.state.packages).toHaveLength(before.state.packages.length + 1);
  expect(after.state.packages.at(-1)).toMatchObject({ sizeId: size.id });
  expect(after.state.stock).toEqual([]);
});

async function publishMonday(page: Page) {
  const days = page.locator('.plan-day');
  await expect(days).toHaveCount(7);
  await days.first().click();
  const editor = page.locator('.plan-editor');
  await editor.getByRole('button', { name: '+ Turno de mañana' }).click();
  await editor.getByRole('button', { name: '+ Turno de noche' }).click();
  await editor.getByLabel('Quién').nth(0).selectOption(ids.cashier);
  await editor.getByLabel('Quién').nth(1).selectOption(ids.support);
  await expect(page.locator('.plan-bar')).toHaveCount(2);
  for (let index = 1; index < 7; index++) {
    await days.nth(index).click();
    await editor.getByLabel('No se abre este día').check();
  }
  await expect(page.getByText('Todo asignado y cubierto.')).toBeVisible();
  await expect(page.locator('.plan-total')).toContainText(/90[.\s]000/);
  await page.getByRole('button', { name: 'Publicar semana' }).click();
  await expect(page.locator('.plan-week-title')).toContainText('Publicada');
}

test('Nómina publica la semana por turnos y Mi horario muestra solo lo propio, sin valores', async ({
  page,
  browser,
}) => {
  await enter(page, true);
  await nav(page, 'Nómina');
  await publishMonday(page);
  await page.getByRole('button', { name: 'Cartel para el grupo' }).click();
  await expect(page.getByRole('img', { name: 'Cartel con los turnos de la semana' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cerrar', exact: true }).click();

  // Subir la tarifa no cambia lo que ya se publicó.
  await page.getByRole('main').getByRole('button', { name: 'Configuración', exact: true }).click();
  await page.getByLabel('Valor · Mañana del lunes').fill('45000');
  await page.getByRole('button', { name: 'Guardar horarios y valores' }).click();
  await expect(page.getByText('Horarios y valores guardados.')).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Programación', exact: true }).click();
  await page.getByRole('button', { name: 'Semana anterior', exact: true }).click();
  await expect(page.locator('.plan-week-title')).toContainText('Publicada');
  await expect(page.locator('.plan-total')).toContainText(/90[.\s]000/);

  const staff = await browser.newPage({ viewport: page.viewportSize() ?? undefined });
  try {
    await enter(staff);
    await nav(staff, 'Mi horario');
    const current = staff.locator('main');
    await expect(current.locator('.my-shifts li')).toHaveCount(1);
    await expect(current.locator('.my-shifts')).toContainText('Mañana · 1 – 5 pm');
    await expect(current.locator('.my-shifts')).toContainText('Te recibe Apoyo de prueba a las 4:30 pm');
    await expect(current).not.toContainText(/30[.\s]000|60[.\s]000|80[.\s]000/);
  } finally {
    await staff.close();
  }
});

test('Nómina liquida la semana con las aperturas de caja, otro administrador la paga y la caja ve su pago', async ({
  page,
  browser,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { payrollWeek: true } });
  await enter(page, true);
  await nav(page, 'Nómina');
  await page.getByRole('main').getByRole('button', { name: 'Liquidación', exact: true }).click();
  const week = page.locator('.pay-main');
  await expect(week.getByText('Por liquidar', { exact: true })).toBeVisible();
  const caja = week.getByRole('table', { name: 'Días de Caja de prueba' });
  await expect(caja.getByRole('row').filter({ hasText: 'Lo cubrió Administrador de prueba' })).toBeVisible();
  await expect(caja.getByRole('row').filter({ hasText: 'Extra' })).toContainText('No estaba programado');
  await expect(week.getByRole('table', { name: 'Días de Apoyo de prueba' })).toContainText(
    'No abre caja: se toma lo programado',
  );
  await expect(week.locator('.pay-kpi').first()).toContainText(/430[.\s]000/);

  // Sin las notas donde no coincide no se puede enviar.
  await page.getByLabel('Se paga desde').selectOption(ids.location);
  const send = page.getByRole('button', { name: 'Enviar para aprobación' });
  await expect(page.getByText('Faltan 2 notas')).toBeVisible();
  await expect(send).toBeDisabled();
  const missing = week.locator('.pay-note input.missing');
  await missing.first().fill('La cubrió el administrador');
  await missing.first().fill('Abrió en la mañana para recibir el pedido');
  await expect(page.getByText('Lista para enviar. La aprueba otro administrador.')).toBeVisible();
  await send.click();
  await expect(week.locator('.pay-steps [aria-current="step"]')).toHaveText('Por aprobar');
  await expect(page.getByText('Tú la armaste: la aprueba otro administrador.')).toBeVisible();

  const reviewer = await browser.newPage({ viewport: page.viewportSize() ?? undefined });
  try {
    await reviewer.goto('/');
    await reviewer.getByRole('button', { name: 'Administrador', exact: true }).click();
    await reviewer.getByLabel('Correo electrónico').fill('other@test.invalid');
    await reviewer.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
    await reviewer.getByRole('button', { name: 'Continuar', exact: true }).click();
    await expect(reviewer.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
    await nav(reviewer, 'Nómina');
    await reviewer.getByRole('main').getByRole('button', { name: 'Liquidación', exact: true }).click();
    await reviewer.getByRole('button', { name: 'Aprobar y registrar pago' }).click();
    const paid = reviewer.locator('.pay-paid');
    await expect(paid).toContainText(/Caja de prueba · \$\s?280[.\s]000/);
    await expect(paid).toContainText(/Apoyo de prueba · \$\s?150[.\s]000/);
    await expect(reviewer.locator('.pay-summary')).toContainText(/Total: \$\s?430[.\s]000/);
  } finally {
    await reviewer.close();
  }

  const staff = await browser.newPage({ viewport: page.viewportSize() ?? undefined });
  try {
    await enter(staff);
    await nav(staff, 'Mi horario');
    const payments = staff.locator('.my-payments > li');
    await expect(payments).toHaveCount(1);
    await expect(payments).toContainText(/280[.\s]000/);
    await payments.locator('summary').click();
    await expect(payments).toContainText('Abrió en la mañana para recibir el pedido');
    await expect(staff.locator('main')).not.toContainText(/150[.\s]000/);
  } finally {
    await staff.close();
  }
});

test('Nómina avisa si otro administrador republica la semana mientras se liquida y no deja enviar la lista vieja', async ({
  page,
  browser,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { payrollWeek: true } });
  await enter(page, true);
  await nav(page, 'Nómina');
  await page.getByRole('main').getByRole('button', { name: 'Liquidación', exact: true }).click();
  const helper = page.getByRole('table', { name: 'Días de Apoyo de prueba' });
  await expect(helper).toContainText('Sáb');
  // En celular la fila de títulos no se muestra: se compara contra lo que había.
  const rows = await helper.getByRole('row').count();
  await page.getByLabel('Se paga desde').selectOption(ids.location);
  const missing = page.locator('.pay-note input.missing');
  await missing.first().fill('Revisado');
  await missing.first().fill('Revisado');
  await expect(missing).toHaveCount(0);
  const send = page.getByRole('button', { name: 'Enviar para aprobación' });
  await expect(send).toBeEnabled();

  // Otro administrador abre el jueves festivo con un turno del apoyo y republica.
  const other = await browser.newPage({ viewport: page.viewportSize() ?? undefined });
  try {
    await other.goto('/');
    await other.getByRole('button', { name: 'Administrador', exact: true }).click();
    await other.getByLabel('Correo electrónico').fill('other@test.invalid');
    await other.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
    await other.getByRole('button', { name: 'Continuar', exact: true }).click();
    await expect(other.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
    await nav(other, 'Nómina');
    await other.getByRole('button', { name: 'Semana anterior', exact: true }).click();
    const days = other.locator('.plan-day');
    await expect(days).toHaveCount(7);
    await days.nth(3).click();
    const editor = other.locator('.plan-editor');
    await editor.getByLabel('No se abre este día').uncheck();
    // Al abrir el día salen un turno de mañana y uno de noche sin asignar: queda solo la mañana.
    await editor.getByLabel('Quién').first().selectOption(ids.support);
    await editor.getByRole('button', { name: 'Quitar el turno 2', exact: true }).click();
    await expect(editor.getByLabel('Quién')).toHaveCount(1);
    // Como publishMonday: se espera a que la pantalla se asiente antes de publicar. En WebKit móvil
    // (CI) el clic no publicaba con el botón en el borde: se centra antes (sugerencia de Cristian).
    await expect(other.getByText('Todo asignado y cubierto.')).toBeVisible();
    const publish = other.getByRole('button', { name: 'Publicar semana' });
    await publish.evaluate((button) => button.scrollIntoView({ block: 'center' }));
    await publish.click();
    await expect(other.locator('.plan-week-title')).toContainText('Publicada');
  } finally {
    await other.close();
  }

  await expect(page.getByText('La semana cambió mientras la tenías abierta')).toBeVisible({ timeout: 20000 });
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: 'Actualizar con lo último' }).click();
  await expect(page.getByText('La semana cambió mientras la tenías abierta')).toHaveCount(0);
  await expect(helper.getByRole('row')).toHaveCount(rows + 1);
  // Las notas ya escritas se conservan.
  await expect(missing).toHaveCount(0);
  await expect(send).toBeEnabled();
  await send.click();
  await expect(page.locator('.pay-main .pay-steps [aria-current="step"]')).toHaveText('Por aprobar');
  await expect(page.locator('.pay-main .pay-kpi').first()).toContainText(/460[.\s]000/);
});

test('Nómina no deja que un borrador viejo pise lo que publicó otro administrador', async ({
  page,
  browser,
}) => {
  await enter(page, true);
  await nav(page, 'Nómina');
  await publishMonday(page);
  const days = page.locator('.plan-day');
  const editor = page.locator('.plan-editor');
  const reason = editor.getByLabel('Motivo en el cartel (opcional)');
  await days.first().click();
  await reason.fill('Cumpleaños');
  await expect(page.locator('.plan-week-title')).toContainText('1 día con cambios');

  const second = await browser.newPage({ viewport: page.viewportSize() ?? undefined });
  try {
    await enter(second, true);
    await nav(second, 'Nómina');
    await second.getByRole('button', { name: 'Semana anterior', exact: true }).click();
    await second.locator('.plan-day').first().click();
    await second.locator('.plan-editor').getByLabel('Motivo en el cartel (opcional)').fill('Fiesta');
    await second.getByRole('button', { name: 'Publicar semana' }).click();
    await expect(second.getByText('Semana publicada. Cada persona ya ve su horario.')).toBeVisible();
  } finally {
    await second.close();
  }

  await page.reload();
  await nav(page, 'Nómina');
  await page.getByRole('button', { name: 'Semana anterior', exact: true }).click();
  const notice = page.getByText('Otro administrador publicó esta semana');
  await expect(notice).toBeVisible();
  await days.nth(2).click();
  await reason.fill('Reunión');
  await expect(notice).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publicar semana' })).toBeDisabled();
  await page.getByRole('button', { name: 'Descartar mis cambios' }).click();
  await expect(notice).toBeHidden();
  await expect(days.first()).toContainText('Fiesta');
});

test('el encargado registra aperturas y solo ve las del turno, sin saldos ni diferencias', async ({
  page,
}) => {
  await enter(page);
  await nav(page, 'Inventario');
  await expect(page.getByRole('heading', { name: 'Aperturas de este turno' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Abrir paquete de vasos' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reportar pérdida' })).toBeVisible();
  await page.getByRole('button', { name: 'Abrir bolsa de líquido' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Sabor').selectOption(ids.flavor);
  await dialog.getByLabel('¿Cómo está el tanque antes de echarla?').selectOption('above_minimum');
  await dialog.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(page.getByText('Bolsa de líquido · Sabor de prueba con licor', { exact: true })).toBeVisible();
  await expect(page.getByText('Lo que no cuadra')).toHaveCount(0);
  await expect(page.getByText('Saldo teórico')).toHaveCount(0);
});

test('muestra los diez círculos del catálogo sobre el color de cada tarjeta', async ({ page }, testInfo) => {
  const names = [
    'Manzana Verde',
    'Fresa Boom',
    'Mango Biche',
    'Maracumango',
    'Santorini',
    'Perla Negra',
    'Ojo de Diablo',
    'Cool Blue',
    'Smirnoff',
    'Red Fantasy',
  ];
  await page.route('**/dexter/snapshot*', async (route) => {
    const response = await route.fetch();
    if (!response.ok() || response.status() === 204) return route.fulfill({ response });
    const snapshot = (await response.json()) as Snapshot;
    if (snapshot.state)
      snapshot.state.flavors = names.map((name, index) => ({
        id: `flavor-${index}`,
        name,
        active: true,
        alcohol: index > 2,
      }));
    await route.fulfill({ response, json: snapshot });
  });
  await enter(page);
  const grid = page.locator('.flavor-grid');
  const badges = grid.locator('.flavor-photo-badge');
  await expect(badges).toHaveCount(names.length);
  for (const badge of await badges.all()) {
    await badge.scrollIntoViewIfNeeded();
    await expect
      .poll(async () =>
        badge.evaluate((element) => {
          const image = element.querySelector('img')!;
          const diameter = element.getBoundingClientRect();
          const art = element.parentElement!.getBoundingClientRect();
          return (
            image.complete &&
            image.naturalWidth > 0 &&
            Math.abs(diameter.width - diameter.height) < 1 &&
            Math.abs(diameter.left + diameter.width / 2 - art.left - art.width / 2) < 1 &&
            diameter.height >= art.height * 0.75 &&
            getComputedStyle(element).borderRadius === '50%'
          );
        }),
      )
      .toBe(true);
  }
  await grid.screenshot({
    path: testInfo.outputPath('circulos-sabores.png'),
    style: 'header { visibility: hidden; }',
  });
});

test('venta sencilla en tres acciones, conserva entregas y evita cobros repetidos al recargar', async ({
  page,
}) => {
  await enter(page);
  await expect(page.getByRole('button', { name: /degustación/i })).toHaveCount(0);
  await expect(page.getByText(/Las degustaciones descuentan/)).toHaveCount(0);
  const started = Date.now();
  await page.getByRole('button', { name: 'Medio 16 onzas' }).click();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await expect(page.getByRole('button', { name: 'Cobrar y entregar', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText('Venta registrada ·')).toBeVisible();
  expect(Date.now() - started).toBeLessThan(10000);
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.getByText('1/1 entregados')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
});
test('un combinado conserva sus sabores al recargar y descuenta solo su porción al entregar y cobrar', async ({
  page,
  request,
}) => {
  await enter(page);
  await page.getByRole('button', { name: 'Medio 16 onzas' }).click();
  await page.getByRole('button', { name: 'Combinado / bomba', exact: true }).click();
  const add = page.getByRole('button', { name: 'Agregar combinado' });
  await expect(add).toBeDisabled();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba sin licor' }).click();
  await expect(add).toBeDisabled();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await expect(page.locator('.mix-portion')).toHaveCount(2);
  await expect(page.locator('.mix-portion').nth(0)).toContainText('1/2 · 8 oz');
  await expect(page.locator('.mix-portion').nth(1)).toContainText('1/2 · 8 oz');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'test-results/seleccion-combinado-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await add.click();
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await expect(page.locator('.cart-total')).toContainText('17.000');
  const sync = page.getByRole('button', { name: 'Estado de sincronización' });
  await expect(sync).toContainText('Sincronizado');
  await page.reload();
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toContainText(
    'Sabor de prueba con licor + Sabor de prueba sin licor',
  );
  await expect(page.locator('.cart-line-head .flavor-portions')).toContainText('1/2 · 8 oz');
  await page.screenshot({
    path: 'test-results/carrito-combinado-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Aumentar cantidad', exact: true }).click();
  await page.getByRole('button', { name: '0/2 entregados', exact: true }).click();
  await expect(page.getByRole('button', { name: '1/2 entregados', exact: true })).toBeVisible();
  await expect(sync).toContainText('Sincronizado');
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await expect(sync).toContainText('Sincronizado');
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody')).toContainText('Sabor de prueba con licor + Sabor de prueba sin licor');
  await expect(page.locator('tbody')).toContainText('2/2 entregados');
  await page.locator('tbody').getByRole('button').first().click();
  await expect(page.getByRole('dialog').locator('.flavor-portions')).toContainText('1/2 · 8 oz');
  const response = await request.get('http://127.0.0.1:5180/dexter/snapshot', {
    headers: {
      authorization: 'Bearer 10000000-0000-4000-8000-000000000001',
      'x-device-id': '20000000-0000-4000-8000-000000000002',
      'x-device-token': 'test-device-token',
    },
  });
  expect(response.ok()).toBe(true);
  const { state } = await response.json();
  const liquids = state.stock.filter((movement: any) => movement.article.startsWith('liquid:'));
  expect(liquids.reduce((sum: number, movement: any) => sum + movement.quantity, 0)).toBe(-32);
  for (const flavor of state.flavors)
    expect(
      liquids
        .filter((movement: any) => movement.article === `liquid:${flavor.id}`)
        .reduce((sum: number, movement: any) => sum + movement.quantity, 0),
    ).toBe(-16);
  expect(state.payments).toHaveLength(1);
  expect(state.payments[0].amount).toBe(34000);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'test-results/combinado-' + test.info().project.name + '.png',
    fullPage: true,
  });
});

test('agrupa la misma mezcla elegida en distinto orden y conserva separado un vaso de un solo sabor', async ({
  page,
}) => {
  await enter(page);
  await page.getByRole('button', { name: 'Combinado / bomba', exact: true }).click();
  const alcohol = page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' });
  const plain = page.getByRole('button').filter({ hasText: 'Sabor de prueba sin licor' });
  await alcohol.click();
  await plain.click();
  await page.getByRole('button', { name: 'Agregar combinado' }).click();
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await plain.click();
  await alcohol.click();
  await page.getByRole('button', { name: 'Agregar combinado' }).click();
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '0/2 entregados', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Un sabor', exact: true }).click();
  await alcohol.click();
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(2);
  await expect(page.locator('.cart-line-head .flavor-portions')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('elimina una degustación existente y deja de mostrar el pedido como pendiente al recargar', async ({
  page,
  request,
}) => {
  await seedTasting(request);
  await enter(page);
  await openSeededOrder(page);
  await expect(page.locator('.tasting-list')).toContainText('1 degustación');
  await expect(page.getByRole('combobox', { name: 'Sabor de la degustación 1', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'test-results/degustacion-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Eliminar degustación 1', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await expect(page.locator('.tasting-list')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await nav(page, 'Pedidos');
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await page.getByRole('button', { name: 'Todos del turno', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(0);
});

test('cambia y elimina el sabor de una degustación conservando los productos del pedido', async ({
  page,
  request,
}) => {
  await seedTasting(request, true);
  await enter(page);
  await openSeededOrder(page);
  const tasting = page.getByRole('combobox', { name: 'Sabor de la degustación 1', exact: true });
  await tasting.selectOption('30000000-0000-4000-8000-000000000002');
  await expect(tasting).toHaveValue('30000000-0000-4000-8000-000000000002');
  await expect(tasting).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  const order = await page.locator('.cart-heading h2').textContent();
  // La corrección debe persistir en el servidor, aunque su aviso temporal ya haya desaparecido.
  await page.reload();
  await expect(page.locator('.cart-heading h2')).toHaveText(order!);
  await expect(tasting).toHaveValue('30000000-0000-4000-8000-000000000002');
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await expect(page.locator('.cart-total')).toContainText('14.000');
  await page.getByRole('button', { name: 'Eliminar degustación 1', exact: true }).click();
  await expect(page.locator('.tasting-list')).toHaveCount(0);
  await expect(page.locator('.cart-line:has(.cart-line-head)')).toHaveCount(1);
  await expect(page.locator('.cart-total')).toContainText('14.000');
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText('Venta registrada ·')).toBeVisible();
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('1/1 entregados');
  await expect(page.locator('tbody')).not.toContainText('degustaciones');
});

test('un aviso nuevo conserva su duración aunque exista un aviso anterior', async ({ page, request }) => {
  await seedTasting(request);
  await page.clock.install();
  await enter(page);
  await openSeededOrder(page);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  const tasting = page.getByRole('combobox', { name: 'Sabor de la degustación 1', exact: true });
  await tasting.selectOption('30000000-0000-4000-8000-000000000002');
  await expect(page.locator('.toast[role="status"]')).toHaveText('Sabor de la degustación corregido.');
  await expect(tasting).toBeEnabled();
  await page.clock.runFor(3000);
  await page.getByRole('button', { name: 'Eliminar degustación 1', exact: true }).click();
  const notice = page.locator('.toast[role="status"]');
  await expect(notice).toHaveText('Degustación eliminada. Se restituyó 1 oz.');
  await page.clock.runFor(1500);
  await expect(notice).toHaveText('Degustación eliminada. Se restituyó 1 oz.');
  await page.clock.runFor(2999);
  await expect(notice).toBeVisible();
  await page.clock.runFor(1);
  await expect(notice).toHaveCount(0);
});

test('corrige y elimina una degustación ya cerrada desde el detalle de pedidos del turno', async ({
  page,
  request,
}) => {
  await seedTasting(request);
  await enter(page);
  await openSeededOrder(page);
  await page.getByRole('button', { name: 'Cerrar solo degustaciones', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Todos del turno', exact: true }).click();
  await page.locator('tbody tr').getByRole('button').first().click();
  const dialog = page.getByRole('dialog');
  const tasting = dialog.getByRole('combobox', { name: 'Sabor de la degustación 1', exact: true });
  await tasting.selectOption('30000000-0000-4000-8000-000000000002');
  await expect(tasting).toHaveValue('30000000-0000-4000-8000-000000000002');
  await expect(dialog).toContainText('Solo degustaciones');
  await dialog.getByRole('button', { name: 'Eliminar degustación 1', exact: true }).click();
  await expect(dialog.locator('.tasting-list')).toHaveCount(0);
  await expect(dialog).toContainText('Cancelado');
  await dialog.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(0);
});

test('cancela un pedido sin cobrar y conserva sus degustaciones fuera de los pendientes', async ({
  page,
  request,
}) => {
  await seedTasting(request, true);
  await enter(page);
  await openSeededOrder(page);
  await expect(page.locator('.tasting-list')).toContainText('1 degustación');
  await page.getByRole('button', { name: 'Cancelar pedido', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await expect(page.getByText('Pedido cancelado. Las degustaciones registradas se conservan.')).toBeVisible();
  await page.getByRole('button', { name: 'Ver pedidos abiertos', exact: true }).click();
  await expect(page.getByText('No hay pedidos abiertos.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await nav(page, 'Pedidos');
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await page.getByRole('button', { name: 'Todos del turno', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('Solo degustaciones');
  await expect(page.locator('tbody')).toContainText('1 degustaciones');
  await expect(page.getByRole('button', { name: 'Entregar pendientes', exact: true })).toHaveCount(0);
});

test('quitar la última unidad cancela el pedido sin registrar una venta', async ({ page }) => {
  await enter(page);
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button', { name: 'Disminuir cantidad', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();
  await nav(page, 'Pedidos');
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await page.getByRole('button', { name: 'Todos del turno', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(0);
});

test('un pedido con productos entregados no permite cancelarse ni quitar su última unidad', async ({
  page,
}) => {
  await enter(page);
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button', { name: '0/1 entregados', exact: true }).click();
  await expect(page.getByRole('button', { name: '1/1 entregados', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancelar pedido', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Disminuir cantidad', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Cobrar y entregar', exact: true })).toBeVisible();
});

test('la PWA sobrevive una recarga sin internet y sincroniza un combinado sin duplicados', async ({
  page,
  context,
}) => {
  await enter(page);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText('Sin conexión.', { exact: false }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Combinado / bomba', exact: true }).click();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba sin licor' }).click();
  await page.getByRole('button', { name: 'Agregar combinado' }).click();
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText('Venta guardada en este equipo, pendiente de sincronizar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('pendientes');
  await page.reload();
  await signInCashierOffline(page);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('pendientes');
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Estado de sincronización' }).click();
  await page.getByRole('button', { name: 'Sincronizar ahora' }).click();
  await expect(page.getByText('Todas tus operaciones están sincronizadas.')).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('Sabor de prueba con licor + Sabor de prueba sin licor');
  await expect(page.locator('tbody .flavor-portions')).toContainText('1/2 · 6 oz');
});

test('la planilla permite registrar los sabores de un combinado y sus porciones', async ({ page }) => {
  await enter(page, true);
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Ingresar desde papel', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog
    .getByRole('combobox', { name: 'Turno al que pertenece *', exact: true })
    .selectOption('40000000-0000-4000-8000-000000000001');
  await dialog.getByRole('textbox', { name: 'Folio único del pedido *', exact: true }).fill('COMBINADO-1');
  await dialog.locator('input[type=file]').setInputFiles('public/dexter.jpg');
  await dialog.getByRole('combobox', { name: 'Sabor', exact: true }).selectOption('__mix__');
  await dialog.getByRole('checkbox', { name: 'Sabor de prueba con licor' }).check();
  await dialog.getByRole('checkbox', { name: 'Sabor de prueba sin licor' }).check();
  await dialog
    .getByRole('combobox', { name: 'Tamaño', exact: true })
    .selectOption('00000000-0000-4000-8000-000000000016');
  await dialog.getByLabel('Precio unitario cobrado', { exact: true }).fill('17000');
  await expect(dialog.locator('.mix-editor')).toContainText('1/2 · 8 oz');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'test-results/planilla-combinado-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await dialog.getByRole('button', { name: 'Registrar pedido desde papel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody')).toContainText('Sabor de prueba con licor + Sabor de prueba sin licor');
  await expect(page.locator('tbody .flavor-portions')).toContainText('1/2 · 8 oz');
});
test('menú adaptable y configuración administrable sin desbordamiento horizontal', async ({ page }) => {
  await enter(page, true);
  await nav(page, 'Configuración');
  await expect(page.getByRole('heading', { name: 'Sabores reales', exact: true })).toBeVisible();
  await nav(page, 'Turno y caja');
  await expect(page.getByRole('heading', { name: 'Turno y caja', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/admin-' + test.info().project.name + '.png', fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('el encargado presenta un conteo sin conocer el valor esperado', async ({ page }) => {
  await enter(page);
  await nav(page, 'Mi turno');
  await page.getByRole('button', { name: 'Contar apertura', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Efectivo contado *', { exact: true })).toHaveValue('');
  await expect(dialog.getByText('Efectivo esperado', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/conteo-' + test.info().project.name + '.png', fullPage: true });
});

test('sube una evidencia desde la cámara o archivo y la vincula a una anulación', async ({
  page,
  request,
}) => {
  await enter(page);
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText('Venta registrada ·')).toBeVisible();
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await page.getByRole('button', { name: 'Solicitar anulación', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Motivo *', exact: true }).selectOption('Error en el pedido');
  await expect(dialog.getByText('Si se botó algo (líquido, dulces o vaso), eso es un daño')).toBeVisible();
  await dialog
    .getByRole('textbox', { name: 'Nota (obligatoria si el motivo es «Otro»)', exact: true })
    .fill('Corrección de prueba con fotografía de soporte');
  await dialog.locator('input[type=file]').setInputFiles('public/dexter.jpg');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(
      async () => {
        const response = await request.get('http://127.0.0.1:5180/dexter/snapshot', {
          headers: {
            authorization: 'Bearer 10000000-0000-4000-8000-000000000004',
            'x-device-id': '20000000-0000-4000-8000-000000000001',
            'x-device-token': 'test-device-token',
          },
        });
        const payload = await response.json();
        return payload.state.attachments.filter(
          (a: any) => a.name === 'dexter.jpg' && a.status === 'uploaded',
        ).length;
      },
      { timeout: 15000 },
    )
    .toBe(1);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');

  // AC-10: la pidió por error, la retira antes de entregar el cierre y queda tachada como «Retirada».
  await nav(page, 'Solicitudes');
  const card = page.locator('.request-card').filter({ hasText: 'Corrección de prueba con fotografía' });
  await card.getByRole('button', { name: 'Retirar', exact: true }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText('Queda como «Retirada» y no cambia nada')).toBeVisible();
  await confirm.getByRole('button', { name: 'Retirar solicitud', exact: true }).click();
  await expect(page.getByText('Solicitud retirada. Si te equivocaste, pide la correcta.')).toBeVisible();
  await expect(card).toHaveClass(/withdrawn/);
  await expect(card).toContainText('Retirada');
  await expect(card.getByRole('button', { name: 'Retirar', exact: true })).toHaveCount(0);
  await nav(page, 'Pedidos');
  await page.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Solicitar anulación', exact: true })).toBeVisible();
});
