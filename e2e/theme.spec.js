import { test, expect } from '@playwright/test';
import { openNav, visit } from './helpers.js';

test('theme toggle switches the dark class on the root and is remembered', async ({ page }) => {
  await visit(page, '#/');
  const root = page.locator('html');
  await expect(root).not.toHaveClass(/(^|\s)dark(\s|$)/);

  await openNav(page);
  await page.getByRole('button', { name: 'Switch to dark theme' }).first().click();
  await expect(root).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(page.getByRole('button', { name: 'Switch to light theme' }).first()).toBeVisible();

  await page.reload();
  await expect(page.getByRole('main')).toBeVisible();
  await expect(root).toHaveClass(/(^|\s)dark(\s|$)/);

  await openNav(page);
  await page.getByRole('button', { name: 'Switch to light theme' }).first().click();
  await expect(root).not.toHaveClass(/(^|\s)dark(\s|$)/);
});
