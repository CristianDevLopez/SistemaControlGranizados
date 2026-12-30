import { signInCashierWithPin } from '../support/offline-terminal.ts';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Actor, CommandType, Snapshot } from '../../src/domain/types.ts';
import { periodStart } from '../../src/domain/business-date.ts';
import { weekDates } from '../../src/domain/payroll-plan.ts';
import { admin, cashier, cmd, support } from '../support/fixture.ts';

// PR 3 · apertura: el programado abre solo; si pide otra persona, el admin ve a quién le toca.
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = (actor: Actor) => ({
  authorization: `Bearer ${actor.id}`,
  'x-device-id': actor.deviceId,
  'x-device-token': 'test-device-token',
});
async function send(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor: Actor,
) {
  const snapshot: Snapshot = await (
    await request.get(`${gateway}/snapshot`, { headers: headers(actor) })
  ).json();
  const response = await request.post(`${gateway}/commands`, {
    headers: headers(actor),
    data: {
      commands: [
        cmd(type, payload, actor, {
          at: new Date().toISOString(),
          branchId: snapshot.branch?.id,
          configVersion: snapshot.state.settings[0].version,
          shiftId: undefined,
        }),
      ],
    },
  });
  return { result: (await response.json()).results[0], snapshot };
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
async function enterAdmin(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill('admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
/** Publica la semana de hoy con un turno de la caja de prueba que empezó hace un rato (hora de Colombia). */
async function publishCurrentTurn(request: APIRequestContext) {
  const colombia = (ms: number) => new Date(ms - 5 * 3600000).toISOString();
  const half = 30 * 60000;
  const startMs = Math.floor((Date.now() - half) / half) * half;
  const date = colombia(startMs).slice(0, 10);
  const start = colombia(startMs).slice(11, 16);
  const end = colombia(startMs + 4 * 3600000).slice(11, 16);
  const week = periodStart(date, 'week');
  const before: Snapshot = await (
    await request.get(`${gateway}/snapshot`, { headers: headers(admin) })
  ).json();
  const version = before.state.settings[0].payroll?.weeks?.find((entry) => entry.week === week)?.version ?? 0;
  const { result } = await send(
    request,
    'payroll',
    {
      action: 'publish_week',
      week,
      version,
      days: weekDates(week).map((day) => ({
        date: day,
        closed: day !== date,
        reason: '',
        shifts: day === date ? [{ personId: cashier.id, kind: 'night', start, end }] : [],
      })),
    },
    admin,
  );
  expect(result, result.message).toMatchObject({ status: 'accepted' });
}

test('Apertura: el cajero programado abre su turno solo y el admin ve a quién le toca si pide otra persona', async ({
  page,
  browser,
  request,
}) => {
  // Sin turnos abiertos y con «Apoyo de prueba» como segunda caja, que no está programada.
  await request.post('http://127.0.0.1:5180/reset', { data: { registerHandoff: true } });
  await publishCurrentTurn(request);
  const asked = await send(request, 'request_shift', {}, { ...support, role: 'encargado' });
  expect(asked.result, asked.result.message).toMatchObject({ status: 'accepted' });

  // El admin ve en Revisiones que no está programada y a quién le toca.
  const reviewer = await browser.newPage({ viewport: page.viewportSize() });
  try {
    await enterAdmin(reviewer);
    await nav(reviewer, 'Revisiones');
    await expect(
      reviewer.getByText(
        /^No está programado a esta hora: le toca a Caja de prueba \(Noche · .+\)\. Si autorizas y se queda al menos la mitad del turno, la nómina le paga a Apoyo el turno de Caja sin pedir nota\. La programación no cambia\.$/,
      ),
    ).toBeVisible();
    await expect(reviewer.getByRole('button', { name: 'Autorizar turno', exact: true })).toBeVisible();
  } finally {
    await reviewer.close();
  }

  // La caja de prueba está programada: ve el aviso y abre sin esperar a un admin.
  await page.goto('/');
  await signInCashierWithPin(page);
  await nav(page, 'Mi turno');
  await expect(page.getByText(/^Te toca Noche · .+\. Abres sin esperar autorización\.$/)).toBeVisible();
  await page.getByRole('button', { name: 'Abrir turno', exact: true }).click();
  await expect(
    page.getByText(
      /^Turno abierto: estás programado \(Noche · .+\)\. Presenta el conteo para empezar a vender\.$/,
    ),
  ).toBeVisible();
  await expect(
    page.getByText('Abriste tu turno programado. Presenta el conteo para empezar a vender.'),
  ).toBeVisible();
  await expect(page.getByText('Apertura pendiente de autorización de un administrador.')).toHaveCount(0);

  const snapshot: Snapshot = await (
    await request.get(`${gateway}/snapshot`, { headers: headers(admin) })
  ).json();
  const shifts = snapshot.state.shifts.map((shift) => [shift.cashierId, shift.status]);
  expect(shifts).toEqual(
    expect.arrayContaining([
      [cashier.id, 'open'],
      [support.id, 'rejected'],
    ]),
  );
});
