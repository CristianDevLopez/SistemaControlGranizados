import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { admin, cashier, cmd, ids } from '../support/fixture.ts';
import type { CommandType, Snapshot } from '../../src/domain/types.ts';

const service = 'http://127.0.0.1:5180';
const gateway = service + '/dexter';
const now = '2026-11-04T20:00:00.000Z';

function headers(actor: typeof cashier) {
  return {
    authorization: 'Bearer ' + actor.id,
    'x-device-id': actor.deviceId,
    'x-device-token': 'test-device-token',
  };
}

async function snapshot(request: APIRequestContext, actor: typeof cashier): Promise<Snapshot> {
  const response = await request.get(gateway + '/snapshot', { headers: headers(actor) });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function sale(request: APIRequestContext) {
  const current = await snapshot(request, cashier);
  async function send(type: CommandType, payload: Record<string, unknown>) {
    const response = await request.post(gateway + '/commands', {
      headers: headers(cashier),
      data: {
        commands: [
          cmd(type, payload, cashier, {
            at: now,
            branchId: current.branch?.id,
            configVersion: current.state.settings[0].version,
          }),
        ],
      },
    });
    const result = (await response.json()).results[0];
    expect(result.status, JSON.stringify(result)).toBe('accepted');
    return result.referenceId;
  }
  const orderId = await send('create_order', {
    lines: [{ flavorId: ids.flavor, sizeId: current.state.sizes[0].id, quantity: 2 }],
  });
  await send('pay', { orderId, deliver: true });
  return orderId;
}

async function login(page: Page, asAdmin: boolean) {
  await page.goto('/');
  if (asAdmin) {
    await page.getByRole('button', { name: 'Administrador', exact: true }).click();
    await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
    await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  } else {
    await expect(page.getByLabel('Usuario', { exact: true })).toBeVisible();
    await page.evaluate(async (gateway) => {
      const response = await fetch(gateway + '/test-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'caja@test.invalid' }),
      });
      const { device } = await response.json();
      await new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open('dexter-v1');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const transaction = db.transaction('meta', 'readwrite');
          transaction.objectStore('meta').put({ key: 'device', value: device });
          transaction.oncomplete = () => {
            db.close();
            resolve();
          };
        };
      });
    }, gateway);
    await page.getByLabel('Usuario', { exact: true }).fill('caja');
    await page.getByLabel('PIN', { exact: true }).fill('123456');
  }
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

async function nav(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    const sidebar = page.locator('.sidebar');
    await expect(sidebar).not.toHaveClass(/mobile-open/);
    await menu.click();
    await expect(sidebar).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}

async function goals(page: Page) {
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Metas', exact: true }).click();
}

test.beforeEach(async ({ request, page }) => {
  expect((await request.post(service + '/reset', { data: { v4: true, now } })).ok()).toBe(true);
  await page.clock.setFixedTime(new Date(now));
});

test('V64-12/13 · Hoy de administrador, aviso de Pedido y edición y archivo con historial', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  await login(page, true);
  await nav(page, 'Hoy');
  await expect(page.getByText('Sin meta semanal vigente')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ver Pedido', exact: true })).toHaveCount(0);
  await expect(page.getByText('Aperturas del turno', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Abrir bandeja de solicitudes' })).toHaveCount(0);
  const orderId = await sale(request);
  await goals(page);
  await page.getByRole('button', { name: 'Crear meta', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Crear meta' });
  await form.getByLabel('Meta en vasos').fill('500');
  await form.getByLabel('Meta en pesos').fill('1200000');
  await form.getByLabel('Repetir cada semana').check();
  await form.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(form).toHaveCount(0);
  await nav(page, 'Hoy');
  await expect(page.getByText('2 de 500 vasos')).toBeVisible();
  await expect(page.getByText('Ventas de hoy', { exact: true })).toBeVisible();
  await expect(page.getByText('Ticket promedio', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Acumulado mensual' })).toBeVisible();
  await expect(page.getByText('Vasos por hora', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ver cantidades por hora', { exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Ver Pedido', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Pedido', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect((await snapshot(request, admin)).state.orders.find((order) => order.id === orderId)?.status).toBe(
    'paid',
  );

  await goals(page);
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Editar meta' });
  await expect(edit.getByLabel('Repetir cada semana')).toBeChecked();
  await edit.getByLabel('Meta en vasos').fill('600');
  await edit.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await nav(page, 'Ventas');
  await expect(page.getByText('2 de 600 vasos')).toBeVisible();
  await goals(page);
  await page.getByRole('button', { name: 'Archivar', exact: true }).click();
  const archive = page.getByRole('dialog', { name: 'Archivar meta' });
  await archive.getByRole('button', { name: 'Archivar meta', exact: true }).click();
  await expect(archive).toHaveCount(0);
  await page.getByText('Historial de la meta').click();
  await expect(page.getByText(/^Antes.*500 vasos/)).toBeVisible();
  await expect(page.getByText(/^Después.*600 vasos/)).toBeVisible();
  await expect(page.getByText(/^Archivada por/)).toBeVisible();
  await nav(page, 'Ventas');
  await expect(page.getByText('Sin metas configuradas para estas fechas')).toBeVisible();
  await nav(page, 'Hoy');
  await expect(page.getByText('Sin meta semanal vigente')).toBeVisible();
});

test('V64-12 · Hoy de caja muestra cantidades y omite importes, metas en pesos y Pedido', async ({
  page,
  request,
}) => {
  await sale(request);
  await login(page, false);
  await nav(page, 'Hoy');
  await expect(page.getByText('Vasos vendidos hoy', { exact: true })).toBeVisible();
  await expect(page.getByText('2 vasos vendidos esta semana.')).toBeVisible();
  await expect(page.getByText('Vasos por hora', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ver cantidades por hora', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ticket promedio', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Ventas de hoy', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Acumulado mensual', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ver Pedido', exact: true })).toHaveCount(0);
  const data = (await snapshot(request, cashier)).state;
  expect(data.goals).toEqual([]);
  expect(Object.keys(data.todayCups!)).toEqual(['days', 'weeklyGoals']);
});

test('Revisiones muestra las dos tarjetas de coincidencia cuando el período no tiene conteos', async ({
  page,
}) => {
  await login(page, true);
  await nav(page, 'Revisiones');
  const cards = page.locator('.first-count-cards');
  await expect(cards.getByRole('heading', { name: 'Aperturas' })).toBeVisible();
  await expect(cards.getByRole('heading', { name: 'Cierres' })).toBeVisible();
  await expect(cards.getByText('Sin conteos en el período')).toHaveCount(2);
});
