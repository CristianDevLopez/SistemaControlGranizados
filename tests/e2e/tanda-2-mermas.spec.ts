import { expect, test } from '@playwright/test';

test('Tanda 2 pérdidas muestra el período, el detalle y los informes desde la navegación', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v4LossReset: true } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();

  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation').getByRole('button', { name: 'Revisiones', exact: true }).click();
  await page.getByRole('button', { name: 'Pérdidas y recuperaciones', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Por resolver' })).toBeVisible();
  const row = page.locator('.loss-row').filter({ hasText: 'Faltante de efectivo' });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('button', { name: /Faltante.*100/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Por tipo' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Por artículo' })).toBeVisible();

  const filter = page.getByRole('button', { name: 'Filtrar', exact: true });
  await filter.focus();
  await page.keyboard.press('Enter');
  const filters = page.getByRole('dialog', { name: 'Filtrar pérdidas' });
  await expect(filters.getByLabel('Mes operativo')).toHaveValue(/^\d{4}-\d{2}$/);
  await page.keyboard.press('Escape');
  await expect(filter).toBeFocused();

  await row.getByRole('button', { name: /Faltante.*100/ }).click();
  const details = page.getByRole('dialog', { name: 'Historia completa' });
  await expect(details.getByRole('heading', { name: 'Componentes y valoración' })).toBeVisible();
  await details.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await page.getByRole('button', { name: 'Ver historial anterior al reinicio' }).click();
  await expect(
    page.getByRole('heading', { name: 'Historial anterior al reinicio · solo consulta' }),
  ).toBeVisible();
  await expect(page.locator('.loss-row').getByRole('button', { name: /Faltante.*700/ })).toBeVisible();
  await page.getByRole('button', { name: 'Volver al conteo vigente' }).click();

  await page.getByRole('link', { name: 'Pérdidas reportadas por artículo y motivo' }).click();
  await expect(page.getByRole('tab', { name: 'Mermas y rendimiento' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(
    page.getByRole('heading', { name: 'Pérdidas reportadas por artículo y motivo' }),
  ).toBeVisible();
  await expect(page.locator('#reportadas')).toBeFocused();
});
