# GrowthPilot AI

> **Retired (17 Dec 2026).** This repository is archived and no longer maintained. Its jobs are covered by the other portfolio engines: indexing by index-engine, AI visibility and on-page fixes by aeo-optimization, backlinks and outreach by backlink-command-center, Amazon earnings by amazon-optimization, and social distribution by the Social-Media pipeline. Its community-rules, pacing and claim checks were carried over to that pipeline as `scripts/growth_guards.py`. The code below still runs, but nothing depends on it.

A self-hosted, approval-gated distribution engine. You submit a site; it reads its pages, finds the places where its audience already is, ranks them by expected value per hour of your time, drafts native content for each one, publishes through official APIs where that is allowed, prepares manual tasks where it is not, and then measures what actually happened. Autopilot repeats that loop at a pace you set (by default at most 2 touches a week per site).

It does one job in the portfolio: off-site distribution. Indexing and IndexNow belong to index-engine, AI-visibility measurement to aeo-optimization, backlink prospecting and the link ledger to backlink-command-center, and Amazon earnings to amazon-optimization. GrowthPilot reads their reports as inputs instead of repeating their work.

It is built to stay inside platform rules. It never creates accounts, never posts to communities that don't allow automation, never fakes engagement, and never reports a submission as a success until it has checked the live page.

## What runs where

| Stage | How it works |
|---|---|
| **Analyse** | Fetches the page (with an SSRF guard), extracts the title, headings, structured data and monetisation signals. Claude then models the audience, keywords, angles, competitors and the claims to avoid. Without an Anthropic key, a heuristic analysis is used instead. Competitor domains are checked before they are kept. |
| **Pages** | The site's sitemap, plus index-engine's `out/urls.csv` (index state) and amazon-optimization's `pages.csv` (Amazon clicks, sessions). Each opportunity is matched to the page that best fits it; blocked and noindex pages are never promoted. |
| **Discover** | Per site, only the channels that fit its audience. Content sites: Pinterest pins, short-video scripts, Facebook groups you list (with their rules), Quora questions, Reddit (each community's rules are read, for threads too), web outreach, your own Bluesky/Mastodon. Technical sites add Hacker News, GitHub lists, Stack Exchange and launch directories. DEV and Hashnode only when you switch them on. Web-search results are read first and kept only if the page is indexable and has a contact. |
| **Score** | Relevance is a gate. Expected value = chance it goes live × visits × the target page's earnings per visit (or key events, or sessions), per hour of your time, against a fixed bar you set. Channel results pool across your sites, weighted by niche, and every assumption is labelled as one. An account with no followers reaches no one. Destinations whose rules are unknown are held; ones that forbid self-promotion are refused. |
| **Create** | Content specific to each platform, written by Claude or by you. Every draft passes quality gates: length, link limits, hashtag limits, hype and engagement-bait detection, caps ratio, similarity to earlier content on any of your sites, ownership, affiliate and AI disclosures, figures and units that must be on the linked page, and endorsement, testing or safety claims ("vet-approved", "I tested", "pet-safe") that the page itself must make. Communities that restrict self-promotion get drafts without your link. |
| **Execute** | DEV, Hashnode, Bluesky and Mastodon through their official APIs. Each connector runs in one of three modes: auto, requires approval (the default), or manual. Rate limits, daily budgets, a cooldown per destination, idempotency keys and the emergency stop all apply before anything is sent. |
| **Manual tasks** | Pinterest (or bulk-upload the pins CSV), short video, Facebook groups, Quora, Reddit, Hacker News, directories, newsletters, journalists and podcasts. Their rules or terms require a person to post. You get the draft, the community rules and a link to the destination; you paste the live URL back afterwards. |
| **Verify** | Status only moves to **Verified** after the live page has been fetched and a link to your site found (its `rel` is recorded). An accepted API request counts as **Submitted**, not **Published**. |
| **Monitor** | Search Console clicks and impressions, GA4 sessions, key events and revenue (UTM-attributed per post), and re-checks of the links GrowthPilot placed. |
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
| Anthropic | Analysis and content | platform.claude.com → API keys |
| Google (Search Console + GA4) | Read-only OAuth for search and traffic data | Google Cloud console: create an OAuth client (Web application), enable the Search Console API, Analytics Data API and Analytics Admin API, and register the redirect URI shown on the Integrations page |
| DEV | Publishes articles with the canonical URL set to your page | dev.to → Settings → Extensions |
| Hashnode | Publishes articles with the canonical URL set | hashnode.com/settings/developer |
| Bluesky | Posts with link cards | Settings → App passwords |
| Mastodon | Posts | Preferences → Development → new application (`read`, `write:statuses`) |
| Reddit | Reliable read access for discovery | reddit.com/prefs/apps → "script" app. **Reddit refuses unauthenticated requests from most servers**, so without this the source shows as unavailable. |
| Brave Search | Web discovery (resource pages, newsletters, editorial) and Quora questions | api.search.brave.com |
| GitHub | Higher API rate limit for list discovery | Fine-grained token with no scopes |
| Stack Exchange | Higher daily quota | stackapps.com app key |

You can also supply `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PERPLEXITY_API_KEY`, `BRAVE_API_KEY` and `GITHUB_TOKEN` as environment variables.

### Sibling engines

GrowthPilot no longer sends IndexNow, samples AI answers, scans for mentions or tracks a site's existing backlinks:
index-engine, aeo-optimization and backlink-command-center own those. It reads their results instead:

- **Index state**: import index-engine's `out/urls.csv` on a site's **Pages** tab (or `POST /api/pages/import`
  with the CSV as `text/csv`). Pages that are not indexed or are blocked are never promotion targets.
- **Earnings**: import amazon-optimization's `reports/<date>/pages.csv`, and set the site's average Amazon earnings
  per click. A page's value per visit is then its Amazon clicks × EPC ÷ sessions.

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
| `GP_SESSION_TTL_HOURS` | `24` | Login session lifetime |
| `GP_TRUST_PROXY` | `loopback` | Proxies to trust for the client IP (used by login rate limiting). Behind a hosting proxy set `1`; the Docker image does. |

Everything else (approval modes, pace, rate limits, budgets, the value bar, Autopilot thresholds, the AI model) is under **Settings** in the app.

## Guardrails

- **Emergency stop** (top right): aborts in-flight jobs immediately and pauses all processing. A publication interrupted mid-request is marked **Needs review** so you can check for a duplicate before retrying.
- **Budgets**: daily AI spend (metered from reported token usage) and a daily cap on executed actions.
- **Rate limits** per connector, plus a cooldown before the same destination is used again.
- **Approval by default** for every publishing connector, with the approval sealed to the exact text, account and rules.
- **Pace**: at most 2 touches a week per site, 48 hours apart, 3 a day across all sites, checked when work is prepared and again when it is sent.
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

Browser end-to-end tests (Playwright, Chromium) drive the built dashboard against a real server:

```powershell
npm run build
npx playwright install chromium   # once
npm run e2e
```

`playwright.config.js` starts `server/index.js` itself on a free port with a fresh temporary `GP_DATA_DIR` (no setup token), so every run begins at first-time setup. A setup step creates the admin through the UI and saves the session; the `desktop` (1280×800) and `mobile` (Pixel 7) projects then cover sign-in/sign-out and a wrong password, the five workspaces and the Growth Engine tabs, old `#/integrations`, `#/settings` and `#/ops` links, the Ctrl+K command palette, the theme toggle, the mobile menu drawer and horizontal overflow, and the emergency stop and resume. No test adds a site, so nothing reaches the network. Tests run one at a time because they share one workspace. `npx playwright test --project=desktop` runs one project; `--headed` or `--ui` shows the browser.

CI (`.github/workflows/ci.yml`) runs on every push: `npm ci` with npm 10 (as Cloudflare's build does), the tests, the dashboard build, bundling the Worker for production and staging, and `scripts/smoke.mjs` against the app running in the Workers runtime (`wrangler dev`). Two more jobs run alongside it: `e2e` (the Playwright suite above; the HTML report and traces are uploaded as the `playwright-report` artifact when it fails) and `docker` (builds the `Dockerfile`, runs it with a temporary volume at `/data` and waits for `/healthz` on port 8787).

`scripts/smoke.mjs <url>` checks any deployment read-only (health, dashboard, security headers, auth). With `--setup --token <setup token>` on a fresh instance it also creates the admin with a random password (saved with `--password-file`, never printed) and runs secrets, the emergency stop, a background analysis and a read of the sibling coordination files. With `--password-file` on an instance it set up earlier, it signs in and runs the same flow (use it on staging, not production).

The test suite (Node's built-in runner) covers authentication and CSRF, credential encryption, analysis, discovery and scoring, the full generate → approve → publish → verify flow against mock platform APIs, quality gates, the emergency stop, rate limits, pacing, claim checks, page inventory, native formats, the learning engine and the Autopilot cycle. `npm run dev:web` starts Vite with hot reload and proxies `/api` to the server on port 8787.

```
server/
  api/          REST routes, auth (scrypt, sessions, CSRF), SSE events
  connectors/   Official API clients: publishing, data sources, Google OAuth
  engine/       analyze, discover, score, content, quality, actions, monitor, pages, channels, optimize, autopilot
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
