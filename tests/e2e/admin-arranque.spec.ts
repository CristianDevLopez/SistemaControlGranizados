import { expect, test, type Page } from '@playwright/test';

const server = 'http://127.0.0.1:5180';
const heading = (page: Page) => page.getByRole('heading', { name: 'Hagamos un gran día.' });
async function login(page: Page) {
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(heading(page)).toBeVisible();
}
const savedBase = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ revision: number } | undefined>((resolve, reject) => {
        const open = indexedDB.open('dexter-v1');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const read = open.result.transaction('meta').objectStore('meta').get('admin-base');
          read.onerror = () => reject(read.error);
          read.onsuccess = () => {
            open.result.close();
            resolve(read.result?.value);
          };
        };
      }),
  );

test('el administrador reabre la app pidiendo solo los cambios y al salir se borra su copia', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { v4: true } });
  const calls: string[] = [];
  page.on('request', (sent) => {
    const path = sent.url().split('/dexter/')[1];
    if (sent.method() !== 'OPTIONS' && /^(snapshot|sync\?)/.test(path ?? '')) calls.push(path);
  });
  await page.goto('/');
  await login(page);
  expect(calls[0]).toBe('snapshot');
  await expect.poll(async () => !!(await savedBase(page))).toBe(true);
  const { revision } = (await savedBase(page))!;
  expect(revision).toBeGreaterThan(0);

  calls.length = 0;
  await page.reload();
  await expect(heading(page)).toBeVisible();
  expect(calls[0]).toBe('sync?since=' + (revision - 1));
  expect(calls).not.toContain('snapshot');

  await page.getByRole('button', { name: /Cerrar sesión \/ Cambiar de usuario/ }).click();
  const confirm = page.getByRole('dialog').getByRole('button', { name: 'Cerrar sesión', exact: true });
  await confirm.click();
  await expect(page.getByRole('button', { name: 'Administrador', exact: true })).toBeVisible();
  expect(await savedBase(page)).toBeUndefined();

  calls.length = 0;
  await login(page);
  expect(calls[0]).toBe('snapshot');
});
