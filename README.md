# GrowthPilot AI

A self-hosted promotion and growth engine. You submit a URL; it analyses the page, finds relevant places to promote it, scores them, drafts content for each one, publishes through official APIs where that is allowed, prepares manual tasks where it is not, and then measures what actually happened. Autopilot repeats that loop on an adaptive schedule.

It is built to stay inside platform rules. It never creates accounts, never posts to communities that don't allow automation, never fakes engagement, and never reports a submission as a success until it has checked the live page.

## What runs where

| Stage | How it works |
|---|---|
| **Analyse** | Fetches the page (with an SSRF guard), extracts the title, headings, structured data and monetisation signals. Claude then models the audience, keywords, angles, competitors and the claims to avoid. Without an Anthropic key, a heuristic analysis is used instead. Competitor domains are checked before they are kept. |
| **Discover** | Hacker News (Algolia), Reddit (communities, their rules, and recommendation threads), GitHub "awesome" lists, unanswered Stack Exchange questions, Brave web search (resource pages, newsletters, directories, editorial, podcasts), a curated platform catalogue, and your own connected channels. |
| **Score** | Eight weighted factors (relevance, audience, traffic, credibility, AI-citation potential, conversion, ease, measured history), reduced by compliance risk. Each score keeps its evidence. Off-topic results are dismissed with a stated reason, and destinations that forbid self-promotion are blocked. |
| **Create** | Content specific to each platform, written by Claude or by you. Every draft passes quality gates: length, link limits, hashtag limits, hype and engagement-bait detection, caps ratio, similarity to earlier content, and numbers that must be traceable to your page. |
| **Execute** | DEV, Hashnode, Bluesky, Mastodon and IndexNow through their official APIs. Each connector runs in one of three modes: auto, requires approval (the default), or manual. Rate limits, daily budgets, a cooldown per destination, idempotency keys and the emergency stop all apply before anything is sent. |
| **Manual tasks** | Reddit, Hacker News, Product Hunt, directories, newsletters, journalists and podcasts. Their rules or terms require a person to post. You get the draft, the community rules and a link to the destination; you paste the live URL back afterwards. |
| **Verify** | Status only moves to **Verified** after the live page has been fetched and a link to your site found (its `rel` is recorded). An accepted API request counts as **Submitted**, not **Published**. |
| **Monitor** | Search Console clicks and impressions, GA4 sessions, key events and revenue (UTM-attributed per channel), backlink re-checks, and brand/competitor mentions on HN, Reddit, Bluesky and Mastodon. |
| **AI visibility** | Tracked prompts are sent to Claude (with web search), OpenAI and Perplexity. Each run stores the model, parameters, prompt hash, raw answers, cited URLs and competitor hits, so it can be reproduced. |
| **Optimise** | Each channel's measured outcomes feed back into its scoring weight. Channels that keep failing pause themselves. The Autopilot interval grows when cycles find nothing, and Autopilot pauses itself after repeated empty or failed cycles. |

## Quick start

Requires **Node.js 22.13 or newer**. No external database is needed: it uses the built-in `node:sqlite`.

```powershell
npm install
npm run build
npm start
```

Open http://localhost:8787 and create the administrator password. Then:

1. **Integrations → Anthropic**: add an API key. Without one, analysis is heuristic and AI writing is off; you can still write content yourself.
2. **Sites → Add sites**: paste one or more URLs (bulk add accepts up to 200).
3. Connect at least one **publishing channel**, plus **Google** for measurement.
4. Turn on **Autopilot** for a site. Approvals and manual tasks collect in the **Inbox**.

## Integrations

Credentials are encrypted at rest with AES-256-GCM and never sent back to the browser. Each integration has a **Test** button.

| Integration | Purpose | Where to get credentials |
|---|---|---|
| Anthropic | Analysis, content, Claude visibility checks | platform.claude.com → API keys |
| Google (Search Console + GA4) | Read-only OAuth for search and traffic data | Google Cloud console: create an OAuth client (Web application), enable the Search Console API, Analytics Data API and Analytics Admin API, and register the redirect URI shown on the Integrations page |
| DEV | Publishes articles with the canonical URL set to your page | dev.to → Settings → Extensions |
| Hashnode | Publishes articles with the canonical URL set | hashnode.com/settings/developer |
| Bluesky | Posts with link cards | Settings → App passwords |
| Mastodon | Posts | Preferences → Development → new application (`read`, `write:statuses`) |
| IndexNow | Notifies participating search engines (such as Bing and Yandex) of new and updated URLs | Leave the key blank to generate one, then host it at `https://your-domain/<key>.txt` |
| Reddit | Reliable read access for discovery | reddit.com/prefs/apps → "script" app. **Reddit refuses unauthenticated requests from most servers**, so without this the source shows as unavailable. |
| Brave Search | Web discovery (resource pages, newsletters, editorial) | api.search.brave.com |
| GitHub | Higher API rate limit for list discovery | Fine-grained token with no scopes |
| Stack Exchange | Higher daily quota | stackapps.com app key |
| OpenAI, Perplexity | Extra AI-visibility providers | Their API consoles |

You can also supply `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`, `BRAVE_API_KEY` and `GITHUB_TOKEN` as environment variables.

### Sibling engines

GrowthPilot coordinates with douphealth/index-engine, aeo-optimization, backlink-command-center and
amazon-optimization through the shared `portfolio-coord/1` files they publish at
`data/coord/<domain>.json` in their public repositories (JSON schema: index-engine
`contracts/portfolio-coord.v1.schema.json`). alexios-hermes-control-plane publishes no such file and is not read.
Before an IndexNow send it checks that:

- the IndexNow owner named in the portfolio's ownership matrix (aeo-optimization `contracts/ownership.yaml`,
  currently index-engine) is not active on the domain. Active means its file was updated within `fresh_days` and
  holds its own IndexNow claims within `active_days`; an owner that publishes no file is not active;
- the domain is not in amazon-optimization's `sites.yaml` (that engine still submits IndexNow for its sites), and
- no sibling sent the same page (compared after normalising the URL) within 30 days and after GrowthPilot saw the page change.
  Claims marked `exact: false` hold nothing.

A held send is cancelled with the reason, and the IndexNow opportunity is not created for domains a sibling owns.
Files are cached for 15 minutes. A file or matrix that cannot be read holds the send (it is retried later) and shows
as "Unreadable" on the site page. Change the owner, branch, repositories or turn this off under `siblings` in Settings.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Keep it on loopback and put a TLS reverse proxy in front for remote access. |
| `GP_PUBLIC_URL` | `http://localhost:PORT` | External URL, used for the OAuth redirect and `Secure` cookies (when it starts with `https://`) |
| `GP_DATA_DIR` | `./data` | Database and master key location |
| `GP_MASTER_KEY` | (generated `data/master.key`) | 32-byte base64 key for credential encryption. Set it in production so the key is not stored next to the database. |
| `GP_WORKER_CONCURRENCY` | `3` | Parallel background jobs |
| `GP_WORKER` | on | Set to `off` to run the API without the worker |
| `GP_SESSION_TTL_HOURS` | `168` | Login session lifetime |
| `GP_TRUST_PROXY` | `loopback` | Proxies to trust for the client IP (used by login rate limiting). Behind a hosting proxy set `1`; the Docker image does. |

Everything else (approval modes, rate limits, budgets, Autopilot thresholds, scoring weights, visibility sampling, the AI model) is under **Settings** in the app.

## Guardrails

- **Emergency stop** (top right): aborts in-flight jobs immediately and pauses all processing. A publication interrupted mid-request is marked **Needs review** so you can check for a duplicate before retrying.
- **Budgets**: daily AI spend (metered from reported token usage) and a daily cap on executed actions.
- **Rate limits** per connector, plus a cooldown before the same destination is used again.
- **Approval by default** for every publishing connector. IndexNow, which only notifies search engines, is the one exception.
- **No fabricated metrics**: every chart shows data that was measured, and lists what each figure counts.

## Deploy

### Cloudflare Workers

The repo deploys to Cloudflare as is. The dashboard is served as static assets. Every API request goes to a single Durable Object, which runs the same Express app against its built-in SQLite storage and runs background jobs and Autopilot from its alarm.

- **Git integration** (Workers → Create → Import a repository): build command `npm run build`, deploy command `npx wrangler deploy`. `wrangler.jsonc` sets up the rest.
- **From your machine:** `npm run deploy` (runs `wrangler login` the first time).
- **Locally in the Workers runtime:** `npm run dev:cf`.
- **Staging:** `npm run deploy:staging` deploys a separate Worker, `growthpilot-ai-staging`, with its own Durable Object and data. Check it with `npm run smoke -- https://growthpilot-ai-staging.<subdomain>.workers.dev` before deploying production.

Required before first use (Worker → Settings → Variables and secrets):

- `GP_SETUP_TOKEN` (secret): a long random value you keep. Creating the admin account asks for it, so nobody who finds the URL first can claim the workspace. Until it is set, setup is refused on Cloudflare.

Optional settings:

- `GP_MASTER_KEY` (secret): encrypts stored credentials. If it is not set, a key is generated on first start and kept in the Durable Object's storage. **Decide before you add any integration:** setting or changing it later makes credentials already saved unreadable, so you would have to enter them again.
- `GP_PUBLIC_URL`: the address used for the Google OAuth redirect. If it is not set, the address of each request is used. Set it when you use a custom domain, so the redirect URI stays the one you registered with Google.

Things to know about the Cloudflare version:

- Everything lives in one Durable Object, in one location. That suits one workspace, which is what GrowthPilot is.
- An open dashboard tab keeps a live-update connection to the Durable Object, which counts as active time on your bill. Close the tab when you don't need it.
- Each alarm pass runs jobs for up to 10 minutes. Jobs cut off by a restart go back in the queue.
- The Workers Free plan's CPU limits may be too tight for login (password hashing) or analysing large pages. If requests fail with CPU-limit errors, move to Workers Paid.

### Docker or any Node.js host

A single long-running Node.js process with its state in a SQLite file. It runs on Fly.io, Railway, Render, a VPS or your own machine, as long as the host has **a persistent disk**.

```powershell
docker build -t growthpilot-ai .
docker run -d -p 8787:8787 -v growthpilot-data:/data -e GP_PUBLIC_URL=https://growth.example.com -e GP_MASTER_KEY=<32-byte base64 key> growthpilot-ai
```

Mount a volume at `/data`, or the database is lost when the container is replaced. Set `GP_PUBLIC_URL` to the HTTPS address. Set `GP_MASTER_KEY` to a key you keep somewhere else; you can generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Run only one instance, because the worker and SQLite assume a single process.

## Portfolio admission and target readiness

Autopilot now observes configurable workspace-wide backlog limits (defaults: 15 pending approvals, 25 manual tasks, 20 approved/running executions). Existing and operator-created work counts toward limits but is never cancelled by these controls. Preparation rechecks capacity inside the action transaction. Blocked cycles back off and continue measurement; connected sites are monitored even before their first promotion. Scheduled work uses normalized opportunity priority with aging, not cross-currency revenue claims.

Autopilot checks the actual promoted URL before drafting and again before unattended execution. Non-HTML responses, failed fetches, redirected targets and external canonicals are held. IndexNow additionally holds noindex and alternate-canonical URLs; a legitimate noindex referral asset is not automatically prohibited. These checks do not prove Google indexation or robots.txt access. The dashboard exposes workspace capacity and ranks sites by best open opportunity score, not opportunity count. AI citation sample counts are descriptive, not comparable consumer-search rankings.

## URL intelligence and repair handoffs

The URL intelligence tab registers submitted URLs, observed Search Console query/page assets and actual Autopilot targets. It preserves live HTTP checks separately from Google indexed-version evidence. Scan checks up to five stale assets; explicit Google checks use the existing read-only OAuth integration and a local limit of 20 attempts per property per UTC day. Routine inspection/recovery ownership remains with Index Engine; coordinate this manual budget with sibling usage. The Hermes request is a local READ_ONLY handoff, not an authenticated dispatch. A property change clears local incompatible analytics and learned measurements; export a backup first if historical data is needed. Snapshots now include the asset registry, repair missions, inspection quota and publication attempts.

## Measurement and recovery hardening

Purpose-specific Anthropic analysis/content models are optional, priced and inherit the selected model by default. A fresh, unchanged automatic draft can resume after capacity contention without a second generation call. Matched AI benchmark comparisons require identical prompt hash, provider, model, search tool and requested sample count across consecutive 14-day windows; incomplete and mixed runs are excluded. Backup restore validates columns and the CLI enables emergency stop until verified.

## Operations

- **Operations → Jobs**: the queue, with retries (exponential backoff) and dead-lettered jobs you can retry or cancel.
- **Operations → Activity log**: a structured log of every decision and action, filterable by level and searchable.
- **Operations → AI usage**: spend per day, purpose and model.
- Back up by copying the data directory while the server is stopped (or use `sqlite3 .backup`). Keep `master.key` (or `GP_MASTER_KEY`): without it the stored credentials cannot be decrypted.

## Development

```powershell
npm test
```

```powershell
npm run dev:web
```

CI (`.github/workflows/ci.yml`) runs on every push: `npm ci` with npm 10 (as Cloudflare's build does), the tests, the dashboard build, bundling the Worker for production and staging, and `scripts/smoke.mjs` against the app running in the Workers runtime (`wrangler dev`).

`scripts/smoke.mjs <url>` checks any deployment read-only (health, dashboard, security headers, auth). With `--setup --token <setup token>` on a fresh instance it also creates the admin with a random password (saved with `--password-file`, never printed) and runs secrets, the emergency stop, a background analysis and a read of the sibling coordination files. With `--password-file` on an instance it set up earlier, it signs in and runs the same flow (use it on staging, not production).

The test suite (Node's built-in runner) covers authentication and CSRF, credential encryption, analysis, discovery and scoring, the full generate → approve → publish → verify flow against mock platform APIs, quality gates, the emergency stop, rate limits, AI-visibility measurement, the learning engine and the Autopilot cycle. `npm run dev:web` starts Vite with hot reload and proxies `/api` to the server on port 8787.

```
server/
  api/          REST routes, auth (scrypt, sessions, CSRF), SSE events
  connectors/   Official API clients: publishing, data sources, Google OAuth
  engine/       analyze, discover, score, content, quality, actions, monitor, visibility, optimize, autopilot
  jobs/         Persistent queue (SQLite) and worker/scheduler
  lib/          HTTP client with SSRF guard, page extraction, text utilities, crypto, logging
  llm/          Claude client with structured outputs and budget metering
web/src/        React dashboard (Vite, Tailwind)
test/           End-to-end and unit tests with a mock platform server
```

## Limits worth knowing

- Results are not guaranteed. The system reports what was measured; rankings, indexing, traffic and AI citations depend on the platforms.
- Search Console data lags 2–3 days, and AI answers vary between runs, so compare trends rather than single points.
- Discovery quality depends on the sources you connect: without Brave Search and Reddit credentials, it relies on Hacker News, GitHub, Stack Exchange and the platform catalogue.

## License

MIT. See [LICENSE](LICENSE).

### Owner portfolio mode

The default `alexios` preset adds 21 public growth properties on first authenticated access to Command Center, Assets or Results. Existing settings and canonical aliases are preserved; no AI requests, publishing or background jobs are triggered by initialization. Set `GP_PORTFOLIO_PRESET=off` before first use for a generic workspace. Tests default to off. Select one, several, all or none on Command Center or Assets. Selection persists in the browser and scopes Results. Discovery and measurement queue real jobs without publishing. Enabling Autopilot requires confirmation and preserves configured publishing policies. Approval queues and emergency stop remain global. Add new websites with Add website. Organic-search totals identify observed GSC reporting coverage, not incremental lift; AI citations are sampled API observations.
