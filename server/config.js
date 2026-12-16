import path from 'node:path';

const root = path.resolve(import.meta.dirname ?? '.', '..');
const port = Number(process.env.PORT || 8787);

export const config = {
  root,
  port,
  host: process.env.HOST || '127.0.0.1',
  dataDir: process.env.GP_DATA_DIR || path.join(root, 'data'),
  publicUrl: (process.env.GP_PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  // Express 'trust proxy': hops (e.g. 1) behind a hosting proxy, 'true', or a subnet list. Default: loopback only.
  trustProxy: parseTrustProxy(process.env.GP_TRUST_PROXY),
  workerConcurrency: Number(process.env.GP_WORKER_CONCURRENCY || 3),
  workerEnabled: process.env.GP_WORKER !== 'off',
  // First-time setup must present this token when set. Public deployments (Cloudflare)
  // require one, so nobody who finds the URL first can claim the workspace.
  setupToken: process.env.GP_SETUP_TOKEN || '',
  // Also required whenever the server listens beyond this machine (e.g. Docker's 0.0.0.0):
  // whoever reaches it first could otherwise claim the workspace.
  requireSetupToken: process.env.GP_REQUIRE_SETUP_TOKEN === '1' || !isLoopback(process.env.HOST || '127.0.0.1'),
  // Allow fetching private/loopback addresses (only for local testing fixtures).
  allowPrivateFetch: process.env.GP_ALLOW_PRIVATE_FETCH === '1',
  // Base URL overrides exist only so tests can point connectors at local mock servers.
  apiBase: {
    devto: process.env.GP_DEVTO_API || 'https://dev.to/api',
    hn: process.env.GP_HN_API || 'https://hn.algolia.com/api/v1',
    github: process.env.GP_GITHUB_API || 'https://api.github.com',
    stackexchange: process.env.GP_SE_API || 'https://api.stackexchange.com/2.3',
    reddit: process.env.GP_REDDIT_API || 'https://oauth.reddit.com',
    redditPublic: process.env.GP_REDDIT_PUBLIC || 'https://www.reddit.com',
    brave: process.env.GP_BRAVE_API || 'https://api.search.brave.com/res/v1',
    hashnode: process.env.GP_HASHNODE_API || 'https://gql.hashnode.com',
    indexnow: process.env.GP_INDEXNOW_API || 'https://api.indexnow.org',
    githubRaw: process.env.GP_GITHUB_RAW || 'https://raw.githubusercontent.com',
  },
  userAgent: 'GrowthPilotAI/1.0 (self-hosted; policy-aware promotion assistant)',
  sessionTtlHours: Number(process.env.GP_SESSION_TTL_HOURS || 24),
  isTest: process.env.NODE_ENV === 'test',
};

export function isLoopback(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());
}

function parseTrustProxy(v) {
  if (!v) return 'loopback';
  if (/^\d+$/.test(v)) return Number(v);
  if (v === 'true' || v === 'false') return v === 'true';
  return v;
}

/**
 * Fails fast on settings that would otherwise break later and quietly: a malformed
 * public URL (OAuth redirects, Secure cookies), a short setup token, nonsense limits.
 * Returns the list of problems; start-up throws if it is not empty.
 */
export function configProblems(c = config, env = process.env) {
  const problems = [];
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) problems.push(`PORT must be 1-65535 (got ${env.PORT})`);
  if (env.GP_PUBLIC_URL) {
    try {
      const u = new URL(env.GP_PUBLIC_URL);
      if (!/^https?:$/.test(u.protocol)) problems.push('GP_PUBLIC_URL must start with http:// or https://');
    } catch {
      problems.push(`GP_PUBLIC_URL is not a valid URL (${env.GP_PUBLIC_URL})`);
    }
  }
  if (env.GP_MASTER_KEY && Buffer.from(env.GP_MASTER_KEY, 'base64').length !== 32) problems.push('GP_MASTER_KEY must be 32 bytes, base64-encoded');
  if (c.setupToken && c.setupToken.length < 16) problems.push('GP_SETUP_TOKEN must be at least 16 characters');
  if (env.GP_BACKUP_KEY && env.GP_BACKUP_KEY.length < 32) problems.push('GP_BACKUP_KEY must be at least 32 characters');
  if (env.GP_BACKUP_S3_ENDPOINT && !(env.GP_BACKUP_S3_BUCKET && env.GP_BACKUP_S3_ACCESS_KEY_ID && env.GP_BACKUP_S3_SECRET_ACCESS_KEY)) problems.push('GP_BACKUP_S3_ENDPOINT needs GP_BACKUP_S3_BUCKET, GP_BACKUP_S3_ACCESS_KEY_ID and GP_BACKUP_S3_SECRET_ACCESS_KEY');
  if (!(c.workerConcurrency >= 1 && c.workerConcurrency <= 20)) problems.push('GP_WORKER_CONCURRENCY must be 1-20');
  if (!(c.sessionTtlHours > 0 && c.sessionTtlHours <= 24 * 30)) problems.push('GP_SESSION_TTL_HOURS must be between 0 and 720');
  // Connector base URLs carry API keys: outside tests they must use HTTPS.
  if (!c.isTest && !c.allowPrivateFetch) {
    for (const [k, v] of Object.entries(c.apiBase || {})) if (!/^https:\/\//.test(v)) problems.push(`The ${k} API base URL must use https:// (${v})`);
  }
  return problems;
}

export function assertValidConfig(c = config, env = process.env) {
  const problems = configProblems(c, env);
  if (problems.length) throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);
}
