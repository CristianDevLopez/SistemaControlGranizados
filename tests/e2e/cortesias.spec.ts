import { expect, test, type Page } from '@playwright/test';
import { admin, cmd, countedItems, fixture } from '../support/fixture.ts';

async function nav(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}

test('el administrador emite y canjea la cortesía de un vaso combinado completo a cero con su consumo', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  await request.post('http://127.0.0.1:5180/reset', { data: { emptyCash: true } });
  const headers = {
    authorization: `Bearer ${admin.id}`,
    'x-device-id': admin.deviceId,
    'x-device-token': 'test-device-token',
  };
  const opened = await request.post('http://127.0.0.1:5180/dexter/commands', {
    headers,
    data: {
      commands: [
        cmd('request_shift', { base: 0 }, admin, { at: new Date().toISOString(), shiftId: undefined }),
      ],
    },
  });
  const opening = (await opened.json()).results[0];
  expect(opening.status).toBe('accepted');
  const counted = await request.post('http://127.0.0.1:5180/dexter/commands', {
    headers,
    data: {
      commands: [
        cmd(
          'submit_blind_count',
          {
            kind: 'opening',
            shiftId: opening.referenceId,
            attempt: 1,
            cash: 0,
            items: countedItems(fixture()),
          },
          admin,
          { at: new Date().toISOString(), shiftId: opening.referenceId },
        ),
      ],
    },
  });
  expect((await counted.json()).results[0].status).toBe('accepted');
  await page.addInitScript(() => {
    const calls: { filename?: string; type?: string; size?: number; text?: string }[] = [];
    Object.defineProperty(window, 'couponShareCalls', { value: calls });
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => calls.length === 0 });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async ({ files, text }: ShareData) => {
        calls.push({ filename: files?.[0]?.name, type: files?.[0]?.type, size: files?.[0]?.size, text });
      },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await nav(page, 'Promociones');
  await page.getByRole('button', { name: 'Generar cortesía', exact: true }).click();
  const form = page.getByRole('dialog');
  await form
    .getByRole('textbox', { name: 'Nombre de la cortesía *', exact: true })
    .fill('Cortesía completa 16 oz');
  await form
    .getByRole('combobox', { name: 'Tamaño del vaso *', exact: true })
    .selectOption('00000000-0000-4000-8000-000000000016');
  await form.getByRole('combobox', { name: 'Tipo de cortesía *', exact: true }).selectOption('yes');
  await form.getByLabel('Mensaje para el cliente (opcional)').fill('Disfruta tu cortesía de prueba');
  await form.getByRole('button', { name: 'Generar código de cortesía', exact: true }).click();
  const generated = page.getByRole('dialog');
  await expect(generated.getByRole('heading', { name: 'Cortesía Dexter’s', exact: true })).toBeVisible();
  await expect(generated).toContainText('1 vaso de 16 oz sin cobro');
  await expect(generated).toContainText('Con licor');
  const code = (await generated.locator('.coupon-preview > strong').textContent())!.trim();
  expect(code).toMatch(/^[A-HJ-NP-Z2-9-]{16,60}$/);
  await expect(generated.getByRole('img', { name: /QR del cupón/ })).toBeVisible();
  await generated.getByRole('button', { name: 'Compartir', exact: true }).click();
  const calls = () =>
    page.evaluate(() => (window as unknown as { couponShareCalls: unknown[] }).couponShareCalls);
  await expect
    .poll(calls)
    .toEqual([
      {
        filename: 'cupon-' + code + '.png',
        type: 'image/png',
        size: expect.any(Number),
        text: expect.stringMatching(/^Disfruta tu cortesía de prueba/),
      },
    ]);
  await generated.getByRole('button', { name: 'Compartir', exact: true }).click();
  await expect(page.getByText('Este equipo no deja adjuntar el QR. Usa Descargar QR.')).toBeVisible();
  await expect
    .poll(async () => (await calls()).at(-1))
    .toEqual({ text: expect.stringMatching(/^Disfruta tu cortesía de prueba/) });
  const download = page.waitForEvent('download');
  await generated.getByRole('button', { name: 'Descargar QR' }).click();
  expect((await download).suggestedFilename()).toBe('cupon-' + code + '.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'test-results/cortesia-generada-' + test.info().project.name + '.png',
    fullPage: true,
  });

  await generated.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await nav(page, 'Mostrador');
  const register = page;
  await register.getByRole('button', { name: 'Medio 16 onzas', exact: true }).click();
  await register.getByRole('button', { name: 'Combinado / bomba', exact: true }).click();
  await register.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await register.getByRole('button').filter({ hasText: 'Sabor de prueba sin licor' }).click();
  await register.getByRole('button', { name: 'Agregar combinado' }).click();
  await expect(register.locator('.cart-total')).toContainText('17.000');
  await register.getByRole('button', { name: 'Redimir cupón, cortesía o promoción', exact: true }).click();
  const checkout = register.getByRole('dialog');
  await checkout.getByRole('textbox', { name: 'Código de cupón o cortesía', exact: true }).fill(code);
  await checkout.getByRole('button', { name: 'Validar', exact: true }).click();
  await expect(checkout.locator('.checkout-amount > strong')).toHaveText(/\$\s*0/);
  await expect(checkout).toContainText('vaso completo sin cobro, con todos sus sabores y componentes');
  await expect(checkout.getByRole('group', { name: 'Medio de pago', exact: true })).toHaveCount(0);
  await expect(checkout.getByText('Efectivo recibido')).toHaveCount(0);
  expect(await register.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await register.screenshot({
    path: 'test-results/cortesia-caja-' + test.info().project.name + '.png',
    fullPage: true,
  });
  await checkout.getByRole('button', { name: 'Registrar cortesía y entregar', exact: true }).click();
  await expect(checkout).toHaveCount(0);
  await expect(register.getByText('Cortesía registrada · $0', { exact: true })).toBeVisible();
  await expect(register.getByRole('heading', { name: 'Nuevo pedido', exact: true })).toBeVisible();

  const response = await request.get('http://127.0.0.1:5180/dexter/snapshot', {
    headers,
  });
  expect(response.ok()).toBe(true);
  const { state } = await response.json();
  expect(state.orders).toHaveLength(1);
  expect(state.orders[0].total).toBe(0);
  expect(state.orders[0].lines[0]).toMatchObject({ quantity: 1, delivered: 1, discount: 17000 });
  expect(state.payments).toHaveLength(0);
  expect(state.coupons[0]).toMatchObject({
    code,
    status: 'redeemed',
    issuedBy: '10000000-0000-4000-8000-000000000001',
  });
  const liquids = state.stock.filter((movement: any) => movement.article.startsWith('liquid:'));
  expect(liquids.map((movement: any) => movement.quantity)).toEqual([-8, -8]);
  expect(state.stock.find((movement: any) => movement.article.startsWith('cup:')).quantity).toBe(-1);

  await nav(register, 'Pedidos');
  await register.getByRole('button', { name: 'Cobrados', exact: true }).click();
  await expect(register.locator('tbody')).toContainText('Cortesía aplicada al vaso completo');
  await expect(register.locator('tbody')).toContainText('1/1 entregados');
  await nav(register, 'Mostrador');
  await register.getByRole('button', { name: 'Medio 16 onzas', exact: true }).click();
  await register.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await register.getByRole('button', { name: 'Redimir cupón, cortesía o promoción', exact: true }).click();
  const reused = register.getByRole('dialog');
  await reused.getByRole('textbox', { name: 'Código de cupón o cortesía', exact: true }).fill(code);
  await reused.getByRole('button', { name: 'Validar', exact: true }).click();
  await expect(reused.getByRole('alert')).toContainText(/redimido/);
  await expect(reused.getByRole('button', { name: 'Confirmar cobro', exact: true })).toBeDisabled();
});
