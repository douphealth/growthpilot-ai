import { test, expect } from '@playwright/test';
import { WORKSPACES, breadcrumb, heading, isMobile, openNav, visit } from './helpers.js';

const hashUrl = (hash) => new RegExp(`${hash.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`);
const engineTabs = (page) => page.getByRole('tablist').first();

test('the sidebar opens each of the five workspaces', async ({ page }) => {
  await visit(page, '#/');
  for (const w of WORKSPACES) {
    await openNav(page);
    const link = page.getByRole('link', { name: w.label, exact: true });
    await link.click();
    await expect(page).toHaveURL(hashUrl(w.hash));
    await expect(heading(page, w.heading)).toBeVisible();
    await expect(breadcrumb(page)).toContainText(w.label);
    if (!isMobile(page)) await expect(link).toHaveAttribute('aria-current', 'page');
  }
});

test('Growth Engine tabs switch between Integrations, Autopilot & limits and Operations', async ({ page }) => {
  await visit(page, '#/integrations');
  const tabs = engineTabs(page);
  await expect(tabs.getByRole('tab')).toHaveText(['Integrations', 'Autopilot & limits', 'Operations']);
  await expect(tabs.getByRole('tab', { name: 'Integrations' })).toHaveAttribute('aria-selected', 'true');
  await expect(heading(page, 'Integrations')).toBeVisible();

  await tabs.getByRole('tab', { name: 'Autopilot & limits' }).click();
  await expect(page).toHaveURL(hashUrl('#/settings'));
  await expect(heading(page, 'Settings')).toBeVisible();
  await expect(tabs.getByRole('tab', { name: 'Autopilot & limits' })).toHaveAttribute('aria-selected', 'true');

  await tabs.getByRole('tab', { name: 'Operations' }).click();
  await expect(page).toHaveURL(hashUrl('#/ops'));
  await expect(heading(page, 'Operations')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Activity log' })).toBeVisible();

  await tabs.getByRole('tab', { name: 'Integrations' }).click();
  await expect(page).toHaveURL(hashUrl('#/integrations'));
  await expect(heading(page, 'Integrations')).toBeVisible();
  await expect(breadcrumb(page)).toContainText('Growth Engine');
});

for (const [hash, tab, title] of [['#/integrations', 'Integrations', 'Integrations'], ['#/settings', 'Autopilot & limits', 'Settings'], ['#/ops', 'Operations', 'Operations']]) {
  test(`old deep link ${hash} opens inside Growth Engine`, async ({ page }) => {
    await visit(page, hash);
    await expect(heading(page, title)).toBeVisible();
    await expect(engineTabs(page).getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    await expect(breadcrumb(page)).toContainText('Growth Engine');
  });
}

test('an unknown route falls back to the Command Center', async ({ page }) => {
  await visit(page, '#/no-such-page');
  await expect(page).toHaveURL(hashUrl('#/'));
  await expect(breadcrumb(page)).toContainText('Command Center');
  await expect(heading(page, WORKSPACES[0].heading)).toBeVisible();
});
