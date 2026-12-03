import { test, expect } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';

test('V64-04/05 · pedido manual, PDF por proveedor, imagen y compartir en el local', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v63: true } });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data: ShareData) => {
        document.documentElement.dataset.sharedFile = data.files?.[0]?.name;
      },
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.locator('.app-shell')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('tab', { name: 'Pedido', exact: true }).click();
  const slider = page.getByRole('slider', { name: 'Días de cobertura' });
  await slider.focus();
  await slider.press('Home');
  await expect(slider).toHaveValue('8');
  await slider.press('End');
  await expect(slider).toHaveValue('90');
  for (const [name, amount] of [
    ['Ojo de Diablo', '12'],
    ['Bombones', '3'],
    ['Vasos 12 oz', '2'],
  ]) {
    await page.getByRole('spinbutton', { name: 'Cantidad a pedir de ' + name, exact: true }).fill(amount);
  }
  const open = page.getByRole('button', { name: 'Descargar pedido', exact: true }),
    dialog = page.getByRole('dialog');
  await open.click();
  await dialog.getByLabel('Nota para el proveedor').fill('Entregar en mostrador');
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Descargar', exact: true }).click();
  const zip = unzipSync(new Uint8Array(await readFile((await (await download).path())!)));
  expect(Object.keys(zip)).toHaveLength(3);
  for (const supplier of ['Frolix', 'QAP', 'Proveedor de vasos']) {
    const entry = Object.entries(zip).find(([name]) => name.includes(supplier))!;
    expect(entry).toBeDefined();
    const pdf = await PDFDocument.load(entry[1]);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getTitle()).toBe('Pedido para ' + supplier);
    const path = test.info().outputPath(supplier + '.pdf');
    await writeFile(path, entry[1]);
    await test.info().attach(supplier + '.pdf', { path, contentType: 'application/pdf' });
  }
  await expect(page.getByText(/^Pedido descargado: Frolix/)).toBeVisible();
  await open.click();
  await dialog.getByRole('combobox', { name: 'Proveedor', exact: true }).selectOption('frolix');
  await dialog.getByRole('combobox', { name: 'Formato', exact: true }).selectOption('png');
  await dialog.getByRole('button', { name: 'Compartir', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.locator('html').getAttribute('data-shared-file')).toMatch(/Frolix.*\.png$/);
  await open.click();
  await dialog.getByRole('combobox', { name: 'Proveedor', exact: true }).selectOption('frolix');
  await dialog.getByRole('combobox', { name: 'Formato', exact: true }).selectOption('png');
  const image = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Descargar', exact: true }).click();
  const png = await readFile((await (await image).path())!);
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  await test.info().attach('Frolix.png', { body: png, contentType: 'image/png' });
});
