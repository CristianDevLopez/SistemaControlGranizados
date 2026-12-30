import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { admin, other, ids, cmd } from '../support/fixture.ts';
import type { CommandType } from '../../src/domain/types.ts';
import { machines } from '../../src/domain/v5-inventory.ts';
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};
async function snapshot(request: APIRequestContext) {
  return (await request.get(gateway + '/snapshot', { headers })).json();
}
async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor = admin,
) {
  const s = await snapshot(request);
  const body = await (
    await request.post(gateway + '/commands', {
      headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
      data: {
        commands: [
          cmd(type, payload, actor, {
            at: new Date().toISOString(),
            branchId: s.branch.id,
            configVersion: s.state.settings[0].version,
          }),
        ],
      },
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
  await expect(page.locator('.app-shell')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
async function approve(request: APIRequestContext, result: { referenceId: string }) {
  await execute(request, 'resolve_change', { requestId: result.referenceId, approve: true }, other);
}
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true } });
});
test('configuración por áreas: tabla de tanques, rayas y propuesta independiente', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await login(page);
  await nav(page, 'Configuración');
  for (const area of [
    'Productos',
    'Inventario',
    'Compras y gastos',
    'Turno y caja',
    'Dinero',
    'Equipo',
    'Metas',
    'Avisos',
    'Registros',
  ])
    await expect(
      page.locator('.main-content').getByRole('button', { name: area, exact: true }),
    ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Parámetros', exact: true })).toHaveCount(0);
  await page.locator('.main-content').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('button', { name: 'Editar todos los tanques', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('table')).toBeVisible();
  await dialog.getByLabel('Capacidad · Sabor de prueba con licor', { exact: true }).fill('12');
  await dialog.getByLabel('Rayas · Sabor de prueba con licor', { exact: true }).fill('1,5; 3; 4,5; 6');
  await dialog.getByRole('button', { name: 'Enviar propuesta', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText('Hay un cambio de tanques esperando aprobación', { exact: true }),
  ).toBeVisible();
  const s = await snapshot(request),
    proposal = s.state.requests.find((r: any) => r.change?.label === 'Configuración de tanques');
  expect(proposal.status).toBe('pending');
  expect(s.state.settings[0].v5?.machines).toBeUndefined();
  await approve(request, { referenceId: proposal.id });
  await page.reload();
  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Abrir bolsa de líquido', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Sabor', { exact: false }).selectOption(ids.flavor);
  await page
    .getByRole('dialog')
    .getByLabel('¿Cómo está el tanque antes de echarla?', { exact: false })
    .selectOption('below_minimum');
  await page.getByRole('dialog').getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(async () => {
      const s = await snapshot(request);
      return s.state.bags.at(-1)?.tankReading?.liters;
    })
    .toBe(0.75);
});
test('reportar pérdida muestra costo, valida evidencia y descuenta al aprobar otro admin', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await execute(request, 'create_shipment', {
    from: 'Medellín',
    supplier: 'Costos de prueba',
    notes: 'Costos',
    items: [
      { article: 'package:00000000-0000-4000-8000-000000000016', quantity: 1, unitCost: 2000 },
      { article: 'sealed_bag:' + ids.flavor, quantity: 1, unitCost: 10000 },
    ],
  });
  await login(page);
  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Reportar pérdida', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: 'Sabor de prueba con licor', exact: true }).check();
  await dialog.getByLabel('Tamaño', { exact: false }).selectOption('00000000-0000-4000-8000-000000000016');
  await expect(dialog.getByLabel('Fecha de la pérdida')).toHaveValue('today');
  await dialog.getByLabel('Fecha de la pérdida').selectOption('yesterday');
  await dialog.getByLabel('Hora aproximada de lo sucedido').fill('00:30');
  await dialog.getByLabel('Motivo', { exact: false }).selectOption('Otro');
  await expect(dialog.getByText(/Revisar cámaras/)).toHaveCount(0);
  await expect(dialog.getByLabel('Nota del motivo')).toHaveAttribute('required', '');
  await dialog.getByLabel('Nota del motivo', { exact: false }).fill('Granizado regado de prueba');
  // AC-06: la foto es obligatoria; sin foto se marca «No hay foto» y la nota explica.
  await expect(dialog.getByLabel('Foto obligatoria', { exact: false })).toHaveAttribute('required', '');
  await dialog.getByRole('checkbox', { name: /^No hay foto/ }).check();
  await expect(dialog.getByLabel('Foto obligatoria', { exact: false })).toHaveCount(0);
  await expect(dialog.getByText(/Costo estimado al precio de compra/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Enviar reporte', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await snapshot(request)).state.requests.some((r: any) => r.reportedLoss))
    .toBe(true);
  const before = await snapshot(request),
    report = before.state.requests.find((r: any) => r.reportedLoss);
  expect(report.status).toBe('pending');
  expect(report.reportedLoss.occurredAt).toMatch(/T05:30:00.000Z$/);
  expect(report.reportedLoss.reasonType).toBe('Otro');
  await execute(request, 'resolve_request', { requestId: report.id, approve: true }, other);
  const after = await snapshot(request);
  expect(
    after.state.stock.filter((m: any) => m.referenceId === report.id && m.reason === 'reported_loss').length,
  ).toBe(2);
  await page.getByRole('button', { name: 'Reportar pérdida', exact: true }).click();
  await page.getByRole('dialog').getByLabel('¿Qué se perdió?', { exact: false }).selectOption('open_bag');
  await page.getByRole('dialog').getByLabel('Sabor', { exact: false }).selectOption(ids.flavor);
  await page.getByRole('dialog').getByLabel('Fracción perdida', { exact: false }).selectOption('0.5');
  await expect(page.getByRole('dialog').getByLabel('Foto obligatoria', { exact: false })).toHaveAttribute(
    'required',
    '',
  );
  // Sin foto, la nota pasa a ser obligatoria.
  await expect(page.getByRole('dialog').getByLabel('Nota (opcional)')).not.toHaveAttribute('required', '');
  await page
    .getByRole('dialog')
    .getByRole('checkbox', { name: /^No hay foto/ })
    .check();
  await expect(page.getByRole('dialog').getByLabel('Nota (obligatoria sin foto)')).toHaveAttribute(
    'required',
    '',
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Cancelar' }).click();
  await page.getByRole('tab', { name: 'Mermas y rendimiento', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Pérdidas reportadas por artículo y motivo' }),
  ).toBeVisible();
  const label = page.getByText('Vasos · 16 oz · Otro', { exact: true });
  const grouped = page.locator('.loss-group').filter({ has: label });
  await label.click();
  await grouped.getByText('Historia completa', { exact: true }).click();
  await expect(grouped.getByText(/Revisar cámaras ±1 h/)).toBeVisible();
});
test('E-05: granizado servido con «Se conservó el vaso» solo descuenta el líquido', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  // Con el costo de la bolsa, el costo del líquido se conoce y no hace falta foto.
  await execute(request, 'create_shipment', {
    from: 'Medellín',
    supplier: 'Costos de prueba',
    notes: 'Costos',
    items: [{ article: 'sealed_bag:' + ids.flavor, quantity: 1, unitCost: 10000 }],
  });
  await login(page);
  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Reportar pérdida', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('checkbox', { name: 'Sabor de prueba con licor', exact: true }).check();
  await dialog.getByLabel('Tamaño', { exact: false }).selectOption('00000000-0000-4000-8000-000000000016');
  const kept = dialog.getByRole('checkbox', { name: /^Se conservó el vaso/ });
  await expect(kept).not.toBeChecked();
  await expect(dialog.getByText(/se volvió a servir en el mismo vaso/)).toBeVisible();
  await kept.check();
  await dialog.getByLabel('Hora aproximada de lo sucedido').fill('00:30');
  await dialog.getByLabel('Fecha de la pérdida').selectOption('yesterday');
  await dialog.getByLabel('Motivo', { exact: false }).selectOption('Otro');
  await dialog.getByLabel('Nota del motivo', { exact: false }).fill('El cliente quería otro sabor');
  await dialog.getByRole('checkbox', { name: /^No hay foto/ }).check();
  await dialog.getByRole('button', { name: 'Enviar reporte', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  let report: any;
  await expect
    .poll(async () => {
      report = (await snapshot(request)).state.requests.find((r: any) =>
        r.reportedLoss?.description?.includes('se conservó el vaso'),
      );
      return !!report;
    })
    .toBe(true);
  expect(Object.keys(report.reportedLoss.components)).toEqual(['liquid:' + ids.flavor]);
  expect(report.reportedLoss.saleArticle).toBeUndefined();
});
test('apertura pide lectura matutina y guarda medición sin ajustar líquido', async ({ page, request }) => {
  test.setTimeout(90000);
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, emptyCash: true } });
  await login(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Iniciar caja', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Base inicial', { exact: false }).fill('0');
  await page.getByRole('dialog').getByRole('button', { name: 'Guardar', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('group', { name: 'Lectura de la mañana', exact: true })).toBeVisible();
  const before = await snapshot(request);
  await dialog.locator('select[name^="morningLevel:"]').first().selectOption('0.25');
  await dialog.locator('select[name^="morningBag:"]').first().selectOption('0.5');
  await dialog.getByLabel('Efectivo contado', { exact: false }).fill('0');
  for (const input of await dialog.locator('.count-list input').all()) await input.fill('0');
  for (const checkbox of await dialog.locator('input[type=checkbox][required]').all()) await checkbox.check();
  await dialog.getByRole('button', { name: 'Enviar conteo', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => {
      const s = await snapshot(request);
      return s.state.counts.at(-1)?.morningReadings?.tanks?.length;
    })
    .toBe(1);
  const after = await snapshot(request);
  expect(after.state.stock.filter((m: any) => m.article.startsWith('liquid:'))).toEqual(
    before.state.stock.filter((m: any) => m.article.startsWith('liquid:')),
  );
});

test('Acciones permite programar arqueo sorpresa sin interrumpir el turno actual', async ({
  page,
  request,
}) => {
  const now = '2026-12-03T16:00:00.000Z';
  await request.post('http://127.0.0.1:5180/test/time', { data: { at: now } });
  await page.clock.setFixedTime(new Date(now));
  await login(page);
  await nav(page, 'Turno y caja');
  const audit = page.getByRole('button', { name: 'Arqueo', exact: true });
  await expect(audit).toHaveCount(0);
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  await audit.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Momento').selectOption('surprise');
  await dialog.getByLabel(/Hora de hoy/).fill('12:00');
  await dialog.getByRole('button', { name: 'Guardar programación', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await snapshot(request)).state.settings[0].scheduledSurpriseAudit?.at)
    .toBe('2026-12-03T17:00:00.000Z');
  expect((await snapshot(request)).state.settings[0].auditId).toBeFalsy();
  await expect(page.getByText(/Programado · Sorpresa · Predeterminado/)).toBeVisible();
  await audit.click();
  await expect(dialog.getByRole('option', { name: 'Sorpresa', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await page.getByRole('button', { name: 'Turno actual', exact: true }).click();
  await expect(audit).toHaveCount(0);
  await page.screenshot({
    path: 'test-results/v61-turno-' + test.info().project.name + '.png',
    fullPage: true,
  });
});

test('E1-05 Tolerancias y avisos ya no pide el umbral de media bolsa y se guarda sin tocar nada', async ({
  page,
  request,
}) => {
  await login(page);
  await nav(page, 'Configuración');
  await page.locator('.main-content').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('button', { name: 'Tolerancias y avisos', exact: true }).click();
  const tolerance = page.getByLabel('Tolerancia de avisos de líquido (oz)', { exact: false });
  await expect(tolerance).toHaveValue('40');
  await expect(page.getByLabel('Umbral de media bolsa para aviso (oz)', { exact: false })).toHaveCount(0);
  await tolerance
    .locator('xpath=ancestor::form')
    .getByRole('button', { name: 'Guardar', exact: true })
    .click();
  await expect
    .poll(async () =>
      (await snapshot(request)).state.requests.some(
        (r: any) => r.status === 'pending' && r.change?.label === 'Configuración de inventario',
      ),
    )
    .toBe(true);
});

test('E1-06 con el interruptor prendido, abrir bolsa pregunta si la anterior quedó vacía', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const rows = machines((await snapshot(request)).state).map((m) => ({ ...m, marks: [1.5, 3, 4.5, 6] }));
  await approve(request, await execute(request, 'v4', { action: 'inventory_configure', machines: rows }));
  await execute(request, 'open_bag', {
    flavorId: ids.flavor,
    machineId: rows.find((m) => m.flavorId === ids.flavor)!.id,
    machineZone: 'below_minimum',
    schemaVersion: 6,
  });
  await login(page);
  const dialog = page.getByRole('dialog');
  const question = dialog.getByLabel('¿La bolsa anterior quedó vacía?', { exact: false });
  const level = dialog.getByLabel('¿Cómo está el tanque antes de echarla?', { exact: false });

  // Apagado, como viene: no se pregunta.
  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Abrir bolsa de líquido', exact: true }).click();
  await dialog.getByLabel('Sabor', { exact: false }).selectOption(ids.flavor);
  await expect(level).toBeVisible();
  await expect(question).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // Se prende en Configuración › Inventario › Tolerancias y avisos, con aprobación de otro admin.
  await nav(page, 'Configuración');
  await page.locator('.main-content').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('button', { name: 'Tolerancias y avisos', exact: true }).click();
  const toggle = page.getByLabel('Al abrir bolsa, preguntar si la anterior quedó vacía', { exact: false });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  // Sin E1-05, el umbral de media bolsa trae 101,442068 y el campo solo acepta un decimal, así que
  // el navegador no deja guardar. E1-05 quita ese campo; mientras tanto se corrige a mano.
  const halfBag = page.getByLabel('Umbral de media bolsa para aviso (oz)', { exact: false });
  if (await halfBag.count()) await halfBag.fill('101.4');
  await toggle.locator('xpath=ancestor::form').getByRole('button', { name: 'Guardar', exact: true }).click();
  let proposalId = '';
  await expect
    .poll(async () => {
      const s = await snapshot(request);
      proposalId =
        s.state.requests.find(
          (r: any) => r.status === 'pending' && r.change?.command?.payload?.askPreviousBagEmpty === true,
        )?.id ?? '';
      return proposalId;
    })
    .not.toBe('');
  await approve(request, { referenceId: proposalId });
  await page.reload();

  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Abrir bolsa de líquido', exact: true }).click();
  await dialog.getByLabel('Sabor', { exact: false }).selectOption(ids.flavor);
  await level.selectOption('below_minimum');
  await question.selectOption('no');
  await dialog.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => {
      // El servidor no devuelve las bolsas en orden de hora: se toma la más reciente.
      const bag = (await snapshot(request)).state.bags
        .toSorted((a: any, b: any) => a.openedAt.localeCompare(b.openedAt))
        .at(-1);
      return [bag?.tankReading?.liters, bag?.previousBagEmpty];
    })
    .toEqual([0.75, false]);
});
