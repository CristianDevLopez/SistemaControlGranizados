import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { strFromU8, unzipSync } from 'fflate';
import { admin, cashier, other, ids, cmd } from '../support/fixture.ts';
import type { Actor, CommandType } from '../../src/domain/types.ts';
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};
async function snapshot(request: APIRequestContext) {
  return (await request.get(gateway + '/snapshot', { headers })).json();
}
async function now(request: APIRequestContext, at: string) {
  await request.post('http://127.0.0.1:5180/test/time', { data: { at } });
}
async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  at: string,
  actor: Actor = cashier,
) {
  await now(request, at);
  const s = await snapshot(request);
  const response = await request.post(gateway + '/commands', {
    headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
    data: {
      commands: [
        cmd(type, payload, actor, { at, branchId: s.branch.id, configVersion: s.state.settings[0].version }),
      ],
    },
  });
  const result = (await response.json()).results[0];
  expect(result.status, JSON.stringify(result)).toBe('accepted');
  return result;
}
async function login(page: Page, email: string) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill(email);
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
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset', {
    data: { v4: true, shiftOpenedAt: '2026-11-30T20:00:00.000Z', now: '2026-12-01T10:30:00.000Z' },
  });
});
test('a las seis termina el pedido pendiente y bloquea otro pedido incluso sin conexión', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await page.clock.setFixedTime(new Date('2026-12-01T10:30:00.000Z'));
  await login(page, 'caja@test.invalid');
  const flavor = page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' });
  await expect(flavor).toBeEnabled();
  await flavor.click();
  await expect(page.getByRole('button', { name: 'Cobrar y entregar', exact: true })).toBeVisible();
  await now(request, '2026-12-01T11:01:00.000Z');
  await page.clock.setFixedTime(new Date('2026-12-01T11:01:00.000Z'));
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText('Venta registrada ·')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Este turno es del 2026-11-30' })).toBeVisible();
  await expect(flavor).toBeDisabled();
  const s = await snapshot(request);
  expect(s.state.orders.at(-1).businessDate).toBe('2026-11-30');
  expect(s.state.orders.at(-1).paidAt).toBe('2026-12-01T11:01:00.000Z');
  expect(s.state.payments.at(-1).businessDate).toBe('2026-11-30');
  await page.context().setOffline(true);
  await expect(flavor).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath('turno-vencido.png'), fullPage: true });
});
test('noviembre conserva las ventas nocturnas y la exportación muestra día operativo y horas reales', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const s = await snapshot(request);
  const lines = [{ flavorId: ids.flavor, sizeId: s.state.sizes[0].id, quantity: 1 }];
  for (const at of ['2026-12-01T04:00:00.000Z', '2026-12-01T07:00:00.000Z']) {
    const created = await execute(request, 'create_order', { lines }, at);
    await execute(request, 'pay', { orderId: created.referenceId, deliver: true }, at);
  }
  await now(request, '2026-12-01T14:00:00.000Z');
  await page.clock.setFixedTime(new Date('2026-12-01T14:00:00.000Z'));
  await login(page, 'admin@test.invalid');
  await nav(page, 'Ventas');
  await expect(
    page.getByText('Día operativo (el turno de la noche cuenta para el día en que abrió)', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('Mes', { exact: true }).fill('2026-11');
  await expect(page.locator('.dashboard-kpi').filter({ hasText: 'Ventas netas' })).toContainText('28.000');
  await expect(page.locator('.dashboard-kpi').filter({ hasText: 'Tickets cobrados' })).toContainText('2');
  await page.getByLabel('Mes', { exact: true }).fill('2026-12');
  await expect(page.locator('.dashboard-kpi').filter({ hasText: 'Tickets cobrados' })).toContainText('0');
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Registros', exact: true }).click();
  await page.getByRole('button', { name: 'Exportación', exact: true }).click();
  await page.getByLabel('Desde (día operativo)', { exact: true }).fill('2026-11-01');
  await page.getByLabel('Hasta (día operativo)', { exact: true }).fill('2026-11-30');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar información', exact: true }).click();
  const file = await download;
  const zip = unzipSync(await readFile((await file.path())!));
  const orders = strFromU8(zip['orders.csv']);
  expect(orders).toContain('businessDate');
  expect(orders).toContain('2026-11-30');
  expect(orders).toContain('2026-12-01T07:00:00.000Z');
  expect(orders.split('\r\n')).toHaveLength(3);
  expect(strFromU8(zip['payments.csv'])).toContain('businessDate');
  expect(strFromU8(zip['tastings.csv'])).toContain('businessDate');
});
test('cambiar el corte crea una propuesta y conserva la fecha del turno al aprobar otro admin', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await page.clock.setFixedTime(new Date('2026-12-01T10:30:00.000Z'));
  await login(page, 'admin@test.invalid');
  await nav(page, 'Configuración');
  await page.locator('.main-content').getByRole('button', { name: 'Turno y caja', exact: true }).click();
  await page.getByRole('button', { name: 'Día operativo', exact: true }).click();
  await expect(page.getByLabel('Hora de corte del día operativo', { exact: false })).toHaveValue('06:00');
  await page.getByLabel('Hora de corte del día operativo', { exact: false }).fill('07:00');
  await page.getByLabel('Vigente desde (fecha de Colombia)', { exact: false }).fill('2026-12-02');
  await page.getByRole('button', { name: 'Enviar propuesta', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await snapshot(request)).state.requests.filter(
          (r: any) => r.change?.label === 'Hora de corte del día operativo',
        ).length,
    )
    .toBe(1);
  const before = await snapshot(request),
    proposal = before.state.requests.find((r: any) => r.change?.label === 'Hora de corte del día operativo');
  expect(before.state.settings[0].operatingCutoffs).toBeUndefined();
  await execute(
    request,
    'resolve_change',
    { requestId: proposal.id, approve: true },
    '2026-12-01T10:30:00.000Z',
    other,
  );
  const after = await snapshot(request);
  expect(after.state.settings[0].operatingCutoffs[0]).toMatchObject({
    minutes: 420,
    effectiveDate: '2026-12-02',
  });
  expect(after.state.shifts[0].businessDate).toBe('2026-11-30');
  expect(after.state.shifts[0].operationalExpiresAt).toBe('2026-12-01T11:00:00.000Z');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Turno del 2026-11-30' })).toBeVisible();
});
