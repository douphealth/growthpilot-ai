// Browser end-to-end tests for the dashboard. Run `npm run build` first, then `npm run e2e`.
// The server is started here against a fresh, temporary data directory on a free port,
// so every run begins at first-time setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig, devices } from '@playwright/test';

const root = import.meta.dirname;
if (!fs.existsSync(path.join(root, 'web', 'dist', 'index.html'))) {
  throw new Error('web/dist is missing: run `npm run build` before `npm run e2e`.');
}

// The config is evaluated by the runner and again by every worker; the env vars keep one port
// and one data directory per run (workers inherit the runner's environment).
if (!process.env.GP_E2E_PORT) {
  const script = "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})";
  process.env.GP_E2E_PORT = execFileSync(process.execPath, ['-e', script]).toString().trim();
}
const cleanup = [];
if (!process.env.GP_E2E_DATA_DIR) {
  process.env.GP_E2E_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-e2e-'));
  cleanup.push(() => fs.rmSync(process.env.GP_E2E_DATA_DIR, { recursive: true, force: true, maxRetries: 5 }));
}

// The server's SPA fallback (res.sendFile with an absolute path) answers 404 when the checkout
// sits under a dot-folder, e.g. a `.claude/worktrees/...` worktree, because `send` ignores dotfile
// path segments. In that case run the same code through a link at a dot-free temporary path;
// --preserve-symlinks keeps Node from resolving it back. CI checkouts have no dot-folder.
let serverRoot = root;
if (path.resolve(root).split(path.sep).some((s) => s.startsWith('.'))) {
  if (!process.env.GP_E2E_LINK) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-e2e-root-'));
    process.env.GP_E2E_LINK = path.join(dir, 'app');
    fs.symlinkSync(root, process.env.GP_E2E_LINK, 'junction');
    // Remove the link itself, never what it points to.
    cleanup.unshift(() => {
      fs.unlinkSync(process.env.GP_E2E_LINK);
      fs.rmdirSync(dir);
    });
  }
  serverRoot = process.env.GP_E2E_LINK;
}
// Runs when the runner exits, after it has stopped the server (which holds the database open on Windows).
process.on('exit', () => {
  for (const fn of cleanup) {
    try {
      fn();
    } catch {
      /* best effort */
    }
  }
});
const nodeFlags = serverRoot === root ? '' : '--preserve-symlinks --preserve-symlinks-main ';

const port = Number(process.env.GP_E2E_PORT);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  // One server and one database: the emergency stop and sign-out change shared state, so tests run one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL,
    colorScheme: 'light',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /global\.setup\.js/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    {
      name: 'desktop',
      dependencies: ['setup'],
      testMatch: /.*\.spec\.js/,
      testIgnore: /mobile\.spec\.js/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, storageState: 'e2e/.auth/admin.json' },
    },
    {
      name: 'mobile',
      dependencies: ['setup'],
      testMatch: /.*\.spec\.js/,
      use: { ...devices['Pixel 7'], storageState: 'e2e/.auth/admin.json' },
    },
  ],
  webServer: {
    command: `node ${nodeFlags}--disable-warning=ExperimentalWarning server/index.js`,
    cwd: serverRoot,
    url: `${baseURL}/healthz`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      PORT: String(port),
      HOST: '127.0.0.1',
      GP_PUBLIC_URL: baseURL,
      GP_DATA_DIR: process.env.GP_E2E_DATA_DIR,
      // Local first-time setup needs no setup token; clear any inherited from the shell.
      GP_SETUP_TOKEN: '',
      GP_REQUIRE_SETUP_TOKEN: '0',
    },
  },
});
