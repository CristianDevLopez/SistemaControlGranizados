import { expect, test, type Page } from '@playwright/test';
import type { Snapshot } from '../../src/domain/types.ts';
import { admin, cashier, support } from '../support/fixture.ts';
import { enterVisibleClosing } from '../support/visible-closing.ts';

const service = 'http://127.0.0.1:5180';
const gateway = service + '/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};

async function navigation(page: Page, name: string) {
  if ((page.viewportSize()?.width ?? 1280) <= 900)
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}

async function exit(page: Page) {
  await page.getByText('Cerrar sesión / Cambiar de usuario', { exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Cambiar de usuario' });
  await modal.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  return modal;
}

async function loginCashier(page: Page, username: string, pin: string) {
  await expect(page.getByText('Caja del local · Ingresa con tu usuario y PIN.')).toBeVisible();
  await page.getByLabel('Usuario', { exact: true }).fill(username);
  await page.getByLabel('PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

async function countOpening(page: Page) {
  await page.getByRole('button', { name: 'Contar apertura', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Conteo de apertura', exact: true });
  await expect(form.getByText(/debería haber/i)).toHaveCount(0);
  await form.getByLabel('Efectivo contado').fill('0');
  for (const field of await form.getByRole('spinbutton').all()) await field.fill('0');
  await form.getByRole('button', { name: 'Enviar conteo', exact: true }).click();
  await expect(form).toHaveCount(0);
}

test('releva a dos cajeros en una tablet y recupera un cierre pendiente con el mismo dueño', async ({
  page,
  request,
}) => {
  test.setTimeout(80000);
  expect((await request.post(service + '/reset', { data: { v4: true, registerHandoff: true } })).ok()).toBe(
    true,
  );
  const snapshot = async () =>
    (await (await request.get(gateway + '/snapshot', { headers })).json()) as Snapshot;

  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await navigation(page, 'Configuración');
  await page.getByRole('button', { name: 'Equipo', exact: true }).click();
  await page.getByRole('button', { name: 'Dispositivos', exact: true }).click();
  await page.getByRole('button', { name: 'Registrar Caja del local', exact: true }).click();
  const registration = page.getByRole('dialog', { name: 'Registrar esta tablet como Caja del local' });
  await registration.getByRole('checkbox').check();
  await registration.getByRole('button', { name: 'Registrar Caja del local', exact: true }).click();
  await expect(registration).toHaveCount(0);
  const device = (await snapshot()).devices.find((item) => item.registerAuthorizedBy === admin.id)!;

  await exit(page);
  await loginCashier(page, cashier.username!, '123456');
  await navigation(page, 'Mi turno');
  await page.getByRole('button', { name: 'Abrir turno', exact: true }).click();
  await countOpening(page);
  const first = (await snapshot()).state.shifts[0];
  expect(first).toMatchObject({ cashierId: cashier.id, deviceId: device.id, status: 'open' });
  // Cerrar sesión siempre sale, aunque el turno siga abierto. El mismo cajero vuelve a entrar y lo cierra.
  await exit(page);
  const pin = page.getByLabel('PIN', { exact: true });
  await expect(pin).toHaveAttribute('type', 'text');
  await expect(pin).toHaveCSS('-webkit-text-security', 'disc');
  await expect(pin).toHaveAttribute('autocomplete', 'off');
  await expect(page.getByLabel('Usuario', { exact: true })).toHaveAttribute('autocomplete', 'off');
  expect((await snapshot()).state.shifts[0].status).toBe('open');
  const username = page.getByLabel('Usuario', { exact: true });
  await username.fill(cashier.username!);
  await username.press('Tab');
  await expect(pin).toBeFocused();
  await pin.fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Mi turno', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Cerrar para relevo', exact: true }).click();
  await enterVisibleClosing(page, '0', {});
  await page.reload();
  await navigation(page, 'Mi turno');
  await expect(page.getByRole('button', { name: 'Entrega de efectivo', exact: true })).toBeVisible();
  await request.post(service + '/test/commands', { data: { paused: true } });
  try {
    await page.getByRole('button', { name: 'Entrega de efectivo', exact: true }).click();
    const close = page.getByRole('dialog', { name: 'Confirmar pagos y repartir efectivo' });
    await close.getByLabel(/Confirmo ambos medios/).check();
    await close.getByLabel(/Efectivo que dejas/).fill('0');
    await close.getByRole('button', { name: 'Enviar cierre' }).click();
    await expect(close).toContainText('Validación pendiente');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('pendientes');
    expect((await snapshot()).state.shifts[0].status).toBe('open');
  } finally {
    await request.post(service + '/test/commands', { data: { paused: false } });
  }
  await page.getByRole('button', { name: 'Estado de sincronización' }).click();
  await page.getByRole('button', { name: 'Sincronizar ahora' }).click();
  await expect.poll(async () => (await snapshot()).state.shifts[0].status).toBe('closed');
  await page.getByRole('dialog').getByRole('button', { name: 'Cerrar', exact: true }).click();
  await exit(page);

  await loginCashier(page, support.username!, '654321');
  await navigation(page, 'Mi turno');
  const closed = await snapshot();
  expect(closed.state.shifts.find((item) => item.id === first.id)?.closingReview).toMatchObject({
    status: 'approved',
    automatic: true,
  });
  await expect(page.getByRole('button', { name: 'Abrir turno', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Abrir turno', exact: true }).click();
  await expect(page.getByText(/Relevo de caja. Cuenta la apertura/)).toBeVisible();
  await countOpening(page);

  const result = (await snapshot()).state;
  const next = result.shifts.find((item) => item.status === 'open')!;
  expect(next).toMatchObject({
    previousRegisterShiftId: first.id,
    cashierId: support.id,
    deviceId: device.id,
  });
  expect(result.counts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'closing', shiftId: first.id, by: cashier.id, cash: 0 }),
      expect.objectContaining({ kind: 'opening', shiftId: next.id, by: support.id, cash: 0 }),
    ]),
  );
});
