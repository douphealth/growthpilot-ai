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

GrowthPilot is one long-running Node.js process (API, dashboard and background worker) that keeps its state in a SQLite file. It needs a host that runs a container or a Node server **with a persistent disk**: Fly.io, Railway, Render, a VPS, or your own machine.

```powershell
docker build -t growthpilot-ai .
docker run -d -p 8787:8787 -v growthpilot-data:/data -e GP_PUBLIC_URL=https://growth.example.com -e GP_MASTER_KEY=<32-byte base64 key> growthpilot-ai
```

Mount a volume at `/data`, or the database is lost when the container is replaced. Set `GP_PUBLIC_URL` to the HTTPS address and `GP_MASTER_KEY` to a key you keep elsewhere (generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`). Run a single instance: the worker and SQLite assume one process.

**Cloudflare Workers and Pages cannot run it.** Workers have no `node:sqlite`, no local disk and no long-running process, so a Cloudflare build only ships the dashboard, with no API behind it. Cloudflare Containers also lose their disk when they sleep. Running on Cloudflare would need a port to D1 or Durable Objects and Cron Triggers.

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
