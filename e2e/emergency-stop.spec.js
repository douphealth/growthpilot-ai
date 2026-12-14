import { test, expect } from '@playwright/test';
import { heading, visit, setKillSwitch } from './helpers.js';

// The header shows "Emergency stop" (or "Stop" on narrow screens) while processing runs.
const stopButton = (page) => page.getByRole('banner').getByRole('button', { name: /^(Emergency stop|Stop)$/ });
const bannerText = 'No jobs run and nothing is published until you resume.';

// Never leave the shared workspace stopped for the next test, whatever happened here.
test.afterEach(async ({ page }) => setKillSwitch(page.request, false));

test('emergency stop shows the stopped banner and resume clears it', async ({ page }) => {
  await visit(page, '#/ops');
  await expect(heading(page, 'Operations')).toBeVisible();
  await expect(page.getByText(bannerText)).toHaveCount(0);

  // Cancel leaves processing running.
  await stopButton(page).click();
  const dialog = page.getByRole('dialog', { name: 'Activate emergency stop?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(bannerText)).toHaveCount(0);

  await stopButton(page).click();
  await dialog.getByRole('button', { name: 'Stop everything' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Emergency stop is on.')).toBeVisible();
  await expect(page.getByText(bannerText)).toBeVisible();
  await expect(stopButton(page)).toHaveCount(0);
  expect((await (await page.request.get('/api/overview')).json()).kill_switch).toBeTruthy();

  // The stop is server state: it survives a reload and shows on every workspace.
  await visit(page, '#/');
  await expect(page.getByText(bannerText)).toBeVisible();

  await page.getByRole('button', { name: 'Resume processing' }).click();
  await expect(page.getByText(bannerText)).toHaveCount(0);
  await expect(stopButton(page)).toBeVisible();
  expect((await (await page.request.get('/api/overview')).json()).kill_switch).toBeFalsy();
});
