import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { admin, other, cashier, cmd, ids } from '../support/fixture.ts';
import type { Actor, CommandType } from '../../src/domain/types.ts';
import { addDays } from '../../src/domain/business-date.ts';
import { shiftBusinessDate } from '../../src/domain/operating-day.ts';
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};
const snapshot = async (request: APIRequestContext) =>
  (await request.get(gateway + '/snapshot', { headers })).json();
async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor: Actor = admin,
) {
  const s = await snapshot(request),
    command = cmd(type, payload, actor, {
      at: new Date().toISOString(),
      configVersion: s.state.settings[0].version,
      branchId: s.branch.id,
    });
  const r = await (
    await request.post(gateway + '/commands', {
      headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
      data: { commands: [command] },
    })
  ).json();
  expect(r.results[0].status, JSON.stringify(r)).toBe('accepted');
  return r.results[0];
}
async function login(page: Page, employee = false) {
  await page.goto('/');
  if (employee) {
    await expect(page.getByLabel('Usuario', { exact: true })).toBeVisible();
    await page.evaluate(async () => {
      const response = await fetch('http://127.0.0.1:5180/dexter/test-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'caja@test.invalid' }),
        }),
        data = await response.json();
      await new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open('dexter-v1');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result,
            tx = db.transaction('meta', 'readwrite');
          tx.objectStore('meta').put({ key: 'device', value: data.device });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    await page.getByLabel('Usuario', { exact: true }).fill('caja');
    await page.getByLabel('PIN', { exact: true }).fill('123456');
  } else {
    await page.getByRole('button', { name: 'Administrador', exact: true }).click();
    await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
    await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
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
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v63: true } });
});

test('cajero: inventario a ciegas, solicitud offline, aprobación independiente y estado final', async ({
  page,
  request,
  context,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const opened = await execute(
    request,
    'open_bag',
    { flavorId: ids.flavor, levelBefore: 'below_minimum', schemaVersion: 6 },
    cashier,
  );
  await login(page, true);
  await nav(page, 'Inventario');
  for (const name of [
    'Abrir bolsa de líquido',
    'Abrir paquete de vasos',
    'Abrir paquete de dulces',
    'Reportar pérdida',
  ])
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Arqueo', exact: true })).toHaveCount(0);
  await expect(page.getByText('Saldo teórico', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Aperturas de este turno' })).toBeVisible();
  await page.screenshot({ path: '.local/v63-cashier-' + test.info().project.name + '.png', fullPage: true });
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Solicitar anulación', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Motivo', { exact: true }).selectOption('Sabor o tamaño equivocado');
  await expect(dialog.getByText('Recuerda registrar aparte la apertura correcta.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Solicitar anulación', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Anulación pendiente', exact: true })).toBeVisible();
  await context.setOffline(false);
  let requestId = '';
  await expect
    .poll(async () => {
      const s = await snapshot(request),
        r = s.state.requests.find((r: any) => r.openingVoid?.openingId === opened.referenceId);
      requestId = r?.id ?? '';
      return !!r;
    })
    .toBe(true);
  const before = await snapshot(request);
  expect(before.state.bags.find((b: any) => b.id === opened.referenceId).voidedAt).toBeUndefined();
  await execute(request, 'v4', { action: 'review_opening_void', requestId, approve: true }, other);
  await expect(page.getByText('Anulada', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Solicitar anulación', exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('admin: filtros de aperturas, pestañas persistentes y revisión de la anulación', async ({
  page,
  request,
}) => {
  const opened = await execute(
    request,
    'open_bag',
    { flavorId: ids.flavor, levelBefore: 'below_minimum', schemaVersion: 6 },
    cashier,
  );
  await execute(
    request,
    'v4',
    {
      action: 'request_opening_void',
      kind: 'bag',
      openingId: opened.referenceId,
      reason: 'Se registró dos veces',
    },
    cashier,
  );
  await execute(
    request,
    'open_bag',
    { flavorId: ids.plain, levelBefore: 'below_minimum', schemaVersion: 6 },
    cashier,
  );
  await login(page);
  await nav(page, 'Inventario');
  const tabs = page.getByRole('tablist', { name: 'Secciones de inventario' }).getByRole('tab');
  await expect(tabs).toHaveText(['Aperturas', 'Saldos', 'Pedido', 'Dulces', 'Mermas y rendimiento']);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: 'Arqueo', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Arqueo global a ciegas' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cerrar', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Aperturas y anulaciones', exact: true })).toBeVisible();
  const filters = page.getByRole('group', { name: 'Filtros de aperturas' });
  const state = (await snapshot(request)).state;
  const day = shiftBusinessDate(
    state,
    state.shifts.find((shift: any) => shift.id === ids.shift),
  );
  await filters.getByLabel('Fecha inicial (día operativo)').fill(addDays(day, -1));
  await expect(page.getByText('Sin aperturas en este filtro')).toBeVisible();
  await filters.getByLabel('Fecha final (opcional)').fill(day);
  await expect(page.locator('.opening-history-row')).toHaveCount(2);
  await filters.getByLabel('Fecha inicial (día operativo)').fill(day);
  await filters.getByLabel('Fecha final (opcional)').fill('');
  await filters.getByLabel('Turno', { exact: true }).selectOption(ids.shift);
  await filters.getByLabel('Tipo', { exact: true }).selectOption('package');
  await expect(page.getByText('Sin aperturas en este filtro')).toBeVisible();
  await filters.getByLabel('Tipo', { exact: true }).selectOption('bag');
  await filters.getByLabel('Artículo', { exact: true }).selectOption('bag:' + ids.flavor);
  await filters.getByLabel('Estado', { exact: true }).selectOption('valid');
  await expect(page.getByText('Sin aperturas en este filtro')).toBeVisible();
  await filters.getByLabel('Estado', { exact: true }).selectOption('pending');
  await expect(page.locator('.opening-history-row')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Anulación pendiente', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Mermas y rendimiento', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lecturas de tanques', exact: true })).toBeVisible();
  await page.screenshot({ path: '.local/v63-admin-' + test.info().project.name + '.png', fullPage: true });
  await page.reload();
  await nav(page, 'Inventario');
  await expect(page.getByRole('tab', { name: 'Mermas y rendimiento', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión')
    .getByRole('button', { name: /^Inventario ·/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Solicitud para anular apertura' })).toBeVisible();
  await page.getByRole('button', { name: 'Aprobar…', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Aprobar anulación', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await snapshot(request)).state.bags.find((b: any) => b.id === opened.referenceId)?.voidedAt,
    )
    .toBeTruthy();
  await nav(page, 'Inventario');
  await page.getByRole('tab', { name: 'Aperturas', exact: true }).click();
  await filters.getByLabel('Estado', { exact: true }).selectOption('voided');
  await expect(page.locator('.opening-history-row')).toHaveCount(1);
  await page.getByText('Ver detalle', { exact: true }).click();
  await expect(page.getByText(new RegExp(`Aprobación.*${admin.name}`))).toBeVisible();
});

test('caja abre dos paquetes de Gusanitos y uno de Bombones offline y sincroniza una sola operación', async ({
  page,
  request,
  context,
}) => {
  await login(page, true);
  await nav(page, 'Inventario');
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Abrir paquete de dulces', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Abrir paquetes de dulces', exact: true });
  await expect(dialog.getByLabel('Gusanitos', { exact: true })).toHaveValue('0');
  await expect(dialog.getByLabel('Bombones', { exact: true })).toHaveValue('0');
  await dialog.getByLabel('Gusanitos', { exact: true }).fill('2');
  await dialog.getByLabel('Bombones', { exact: true }).fill('1');
  await dialog.getByRole('button', { name: 'Registrar aperturas', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const gusanitos = page.locator('.opening-history-row').filter({ hasText: 'Gusanitos' });
  await expect(gusanitos).toHaveCount(2);
  await expect(page.locator('.opening-history-row').filter({ hasText: 'Bombones' })).toHaveCount(1);
  expect((await snapshot(request)).state.bags).toHaveLength(0);
  await gusanitos.first().getByRole('button', { name: 'Solicitar anulación', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Solicitar anulación', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await context.setOffline(false);
  await expect
    .poll(async () =>
      (await snapshot(request)).state.requests.some((r: any) => r.openingVoid?.kind === 'candy'),
    )
    .toBe(true);
  const opened = (await snapshot(request)).state;
  expect(opened.bags).toHaveLength(3);
  expect(new Set(opened.bags.map((bag: any) => bag.openingEffect.eventId)).size).toBe(1);
  const cancellation = opened.requests.find((r: any) => r.openingVoid?.kind === 'candy');
  await execute(
    request,
    'v4',
    { action: 'review_opening_void', requestId: cancellation.id, approve: true },
    other,
  );
  await expect(gusanitos.getByText('Anulada', { exact: true })).toBeVisible();
  await expect(gusanitos.getByText('Válida', { exact: true })).toBeVisible();
  await expect(
    page.locator('.opening-history-row').filter({ hasText: 'Bombones' }).getByText('Válida', { exact: true }),
  ).toBeVisible();
  expect((await snapshot(request)).state.bags.filter((bag: any) => bag.voidedAt)).toHaveLength(1);
});

test('acciones agrupadas, programación personalizada editable y cancelación de sorpresa', async ({
  page,
  request,
}) => {
  await login(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  for (const name of [
    'Programar arqueo de apertura',
    'Programar arqueo sorpresa',
    'Iniciar arqueo sorpresa ahora',
    'Elegir insumos para el cierre',
  ])
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(
    page.getByText(
      'Quien abra el próximo turno cuenta a ciegas lo que elijas, antes de vender. Si no cuadra, cuenta otra vez y un admin lo revisa.',
    ),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Programar arqueo de apertura', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel('Tipo de arqueo').selectOption('custom');
  await dialog.getByRole('checkbox', { name: 'Marcar todo · Bolsas selladas', exact: true }).check();
  await expect(dialog.getByText(/La próxima apertura contará:/)).toContainText('Ojo de Diablo');
  await page.screenshot({
    path: '.local/v63-audit-setup-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await dialog.getByRole('button', { name: 'Guardar programación', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await snapshot(request)).state.settings[0].nextOpeningAudit?.items.length)
    .toBe(3);
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Tipo de arqueo')).toHaveValue('custom');
  await expect(dialog.getByRole('checkbox', { name: 'Contar efectivo', exact: true })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Volver', exact: true }).click();
  await page.getByRole('button', { name: 'Quitar', exact: true }).click();
  await expect.poll(async () => !!(await snapshot(request)).state.settings[0].nextOpeningAudit).toBe(false);
  await page.getByRole('button', { name: 'Programar arqueo sorpresa', exact: true }).click();
  dialog = page.getByRole('dialog');
  const tomorrow = new Date(Date.now() + 86400000 - 5 * 3600000).toISOString().slice(0, 16);
  await dialog.getByLabel('Fecha y hora (Colombia)', { exact: false }).fill(tomorrow);
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/Programado: Arqueo sorpresa/)).toBeVisible();
  await page.getByRole('button', { name: 'Quitar', exact: true }).click();
  await expect
    .poll(async () => !!(await snapshot(request)).state.settings[0].scheduledSurpriseAudit)
    .toBe(false);
});

test('el arqueo global muestra contado/esperado y permite rechazar o aprobar como referencia', async ({
  page,
  request,
}) => {
  const s = await snapshot(request),
    items = Object.fromEntries(
      Object.entries(s.state.counts[0].items).filter(([key]) => !key.startsWith('liquid:')),
    ),
    payload = {
      action: 'global_count',
      shiftId: ids.shift,
      cash: 20000,
      items,
      machineLevels: Object.fromEntries(s.state.flavors.map((f: any) => ['machine:' + f.id, 0.5])),
      openBagLevels: Object.fromEntries(s.state.flavors.map((f: any) => [f.id, 0])),
    };
  // The machine IDs are resolved through the same domain helper used by the form.
  const { machines } = await import('../../src/domain/v5-inventory.ts');
  payload.machineLevels = Object.fromEntries(machines(s.state).map((m) => [m.id, 0.5]));
  await execute(request, 'v4', payload, cashier);
  await execute(request, 'v4', payload, cashier);
  await login(page);
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión')
    .getByRole('button', { name: /^Inventario ·/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Arqueo global por aprobar', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Esperado', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Rechazar', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel('Motivo de la revisión', { exact: false }).fill('Repetir el conteo físico');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await execute(request, 'v4', payload, cashier);
  await execute(request, 'v4', payload, cashier);
  await page.reload();
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión')
    .getByRole('button', { name: /^Inventario ·/ })
    .click();
  await page.getByRole('button', { name: 'Aprobar…', exact: true }).click();
  dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('checkbox', { name: 'Elegir este arqueo como nueva referencia de inventario' }),
  ).toBeVisible();
  await dialog.getByLabel('Motivo de la revisión', { exact: false }).fill('Conteo físico revisado');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('la apertura personalizada muestra y guarda solo tres sabores, sin efectivo ni lecturas adicionales', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v63: true, noShift: true } });
  const s = await snapshot(request),
    items = s.state.flavors.map((f: any) => 'sealed_bag:' + f.id);
  await execute(request, 'start_audit', {
    when: 'next_opening',
    mode: 'custom',
    cash: false,
    items,
    payments: [],
  });
  await login(page, true);
  await nav(page, 'Mi turno');
  await page.getByRole('button', { name: 'Abrir turno', exact: true }).click();
  let shiftId = '';
  await expect
    .poll(async () => {
      shiftId = (await snapshot(request)).state.shifts[0]?.id ?? '';
      return !!shiftId;
    })
    .toBe(true);
  await execute(request, 'authorize_shift', { shiftId });
  await page.getByRole('button', { name: 'Contar apertura', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('spinbutton')).toHaveCount(3);
  await page.screenshot({
    path: '.local/v63-three-flavors-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await expect(dialog.getByText('Efectivo contado', { exact: true })).toHaveCount(0);
  for (const field of await dialog.getByRole('spinbutton').all()) await field.fill('15');
  await dialog.getByRole('button', { name: 'Enviar conteo', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const after = await snapshot(request),
    count = after.state.counts.find((c: any) => c.shiftId === shiftId);
  expect(Object.keys(count.items).sort()).toEqual([...items].sort());
  expect(count.cash).toBeUndefined();
});
