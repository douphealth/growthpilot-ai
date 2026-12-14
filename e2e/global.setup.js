import fs from 'node:fs';
import path from 'node:path';
import { test as setup, expect } from '@playwright/test';
import { ADMIN_PASSWORD, AUTH_FILE, breadcrumb } from './helpers.js';

// First-time setup through the UI: the fresh workspace asks for an administrator password,
// then lands in the dashboard. The session is saved for the desktop and mobile projects.
setup('first-time setup creates the admin and opens the dashboard', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Create your workspace' })).toBeVisible();
  await expect(page.getByLabel('Setup token')).toHaveCount(0);

  // Mismatched confirmation is caught before anything is sent.
  await page.getByLabel(/^Password/).fill(ADMIN_PASSWORD);
  await page.getByLabel('Confirm password').fill(`${ADMIN_PASSWORD}x`);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('alert')).toHaveText('Passwords do not match');

  await page.getByLabel('Confirm password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Create workspace' }).click();

  await expect(breadcrumb(page)).toContainText('Command Center');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('next audience');
  await expect(page.getByRole('link', { name: 'Add your first site', exact: true })).toBeVisible();

  const status = await page.request.get('/api/auth/status');
  expect(await status.json()).toMatchObject({ setup_required: false, authenticated: true });

  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  await page.context().storageState({ path: AUTH_FILE });
});
