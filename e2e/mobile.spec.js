import { test, expect } from '@playwright/test';
import { WORKSPACES, breadcrumb, heading, isMobile, visit } from './helpers.js';

test.beforeEach(async ({ page }) => {
  test.skip(!isMobile(page), 'mobile layout only');
});

const overflow = (page) => page.evaluate(() => {
  const el = document.documentElement;
  return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
});

test('the menu drawer opens, navigates and closes', async ({ page }) => {
  await visit(page, '#/');
  const menu = page.getByRole('button', { name: 'Open menu' });
  const decisions = page.getByRole('link', { name: 'Decisions', exact: true });
  await expect(menu).toBeVisible();
  await expect(decisions).toBeHidden();

  await menu.click();
  await expect(decisions).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await decisions.click();

  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(heading(page, 'Decisions')).toBeVisible();
  await expect(breadcrumb(page)).toContainText('Decisions');
  await expect(decisions).toBeHidden();
});

const PAGES = [...WORKSPACES.map((w) => [w.hash, w.heading]), ['#/settings', 'Settings'], ['#/ops', 'Operations']];
for (const [hash, title] of PAGES) {
  test(`no horizontal overflow on ${hash}`, async ({ page }) => {
    await visit(page, hash);
    await expect(heading(page, title)).toBeVisible();
    const { scrollWidth, clientWidth } = await overflow(page);
    expect(scrollWidth, `${hash} is ${scrollWidth}px wide in a ${clientWidth}px viewport`).toBeLessThanOrEqual(clientWidth + 1);
  });
}

test.describe('signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test('no horizontal overflow on the sign-in page', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    const { scrollWidth, clientWidth } = await overflow(page);
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth + 1);
  });
});
