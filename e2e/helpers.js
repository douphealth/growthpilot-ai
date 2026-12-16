import { expect } from '@playwright/test';

// Test-only administrator password for the throwaway workspace each run creates.
export const ADMIN_PASSWORD = 'e2e-admin-password-0123';
export const AUTH_FILE = 'e2e/.auth/admin.json';

// Workspaces as the sidebar names them, the hash path they open, and the page heading they render.
export const WORKSPACES = [
  { label: 'Command Center', hash: '#/', heading: /next audience|to decide|opportunities/ },
  { label: 'Assets', hash: '#/sites', heading: 'Assets' },
  { label: 'Growth Engine', hash: '#/integrations', heading: 'Integrations' },
  { label: 'Decisions', hash: '#/inbox', heading: 'Decisions' },
  { label: 'Results', hash: '#/results', heading: 'Verified outcomes' },
];

export const isMobile = (page) => page.viewportSize().width < 768;

/** The sidebar is always visible on desktop; on mobile it lives in the menu drawer. */
export async function openNav(page) {
  if (!isMobile(page)) return;
  await page.getByRole('button', { name: 'Open menu' }).click();
  await expect(page.getByRole('link', { name: 'Command Center' })).toBeVisible();
}

export const heading = (page, name) => page.getByRole('heading', { level: 1, name });
export const breadcrumb = (page) => page.getByRole('navigation', { name: 'Breadcrumb' });

/** Opens a hash route and waits for the signed-in shell. */
export async function visit(page, hash) {
  await page.goto(`/${hash}`);
  await expect(page.getByRole('main')).toBeVisible();
}

export async function setKillSwitch(request, on) {
  const res = await request.post('/api/kill-switch', { headers: { 'x-gp-csrf': '1' }, data: { on } });
  expect(res.ok()).toBeTruthy();
}
