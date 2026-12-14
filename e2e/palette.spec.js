import { test, expect } from '@playwright/test';
import { heading, visit } from './helpers.js';

test('Ctrl+K opens the command palette, filters, and Enter navigates', async ({ page }) => {
  await visit(page, '#/');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toHaveCount(0);

  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  const search = palette.getByRole('textbox', { name: 'Search' });
  await expect(search).toBeFocused();
  // Unfiltered: every workspace and the built-in commands are listed.
  for (const name of ['Command Center', 'Assets', 'Growth Engine', 'Decisions', 'Results', 'Add sites']) {
    await expect(palette.getByRole('option', { name, exact: true })).toBeVisible();
  }

  await search.fill('zzz-nothing');
  await expect(palette.getByRole('option')).toHaveCount(0);
  await expect(palette).toContainText('No matches for');

  await search.fill('result');
  await expect(palette.getByRole('option')).toHaveText(['Results']);
  await expect(palette.getByRole('option', { name: 'Results' })).toHaveAttribute('aria-selected', 'true');
  await search.press('Enter');

  await expect(palette).toHaveCount(0);
  await expect(page).toHaveURL(/#\/results$/);
  await expect(heading(page, 'Verified outcomes')).toBeVisible();
});

test('the palette moves with arrow keys and closes with Escape', async ({ page }) => {
  await visit(page, '#/');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await page.keyboard.press('Control+k');
  const search = palette.getByRole('textbox', { name: 'Search' });
  await search.fill('a');
  const first = palette.getByRole('option').first();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await search.press('ArrowDown');
  await expect(first).toHaveAttribute('aria-selected', 'false');
  await expect(palette.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
  await search.press('Escape');
  await expect(palette).toHaveCount(0);
  await expect(page).toHaveURL(/#\/$/);
});
