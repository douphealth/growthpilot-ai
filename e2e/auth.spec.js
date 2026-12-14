import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, breadcrumb, openNav } from './helpers.js';

// Start signed out, with a session of its own: signing out must not end the shared saved session.
test.use({ storageState: { cookies: [], origins: [] } });

test('sign in, sign out, and a wrong password shows an error', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByLabel('Confirm password')).toHaveCount(0);

  await page.getByLabel(/^Password/).fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(breadcrumb(page)).toContainText('Command Center');

  await openNav(page);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  expect(await (await page.request.get('/api/auth/status')).json()).toMatchObject({ authenticated: false });

  await page.getByLabel(/^Password/).fill('definitely-not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Invalid password');
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

  await page.getByLabel(/^Password/).fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(breadcrumb(page)).toContainText('Command Center');
  await page.reload();
  await expect(breadcrumb(page)).toContainText('Command Center');
});
