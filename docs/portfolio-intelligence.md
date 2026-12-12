# Portfolio intelligence

The authenticated GET /api/portfolio endpoint and due-cycle scheduler share a read-only planning model. The score combines the existing site's priority with discounted estimated sessions per work hour; the units are not mixed with revenue or key events. A two-hour overdue rule prevents starvation. Only due Autopilot cycles are queued; existing job priorities, dedupe, publishing policies, budgets and cooldowns still apply. The planner is advisory: discovery, quality and action policy can change before execution.

The dashboard reports the last 28 completed UTC days from stored analytics, including observed zero values and missing data separately. GSC property totals can overlap between sites; GA4 metrics are hostname filtered. AI citation counts are API samples, not consumer search rankings. Revenue is not aggregated because the stored metrics do not carry a currency.

Manual-mode connectors are counted as manual work. No-key formats that need a writer avoid unnecessary page fetches. Stale GA4 data no longer supplies measured calibration. A budget-blocked cycle resumes in the next UTC budget window. Cancellation and emergency stops are checked before action creation and after discovery. Sibling cache entries include owner and branch, coalesce concurrent reads, and retry unknown results sooner.

Settings supports optional Anthropic analysis and writing model routes; both use the same pricing/reservation logic. Existing defaults and OpenAI-compatible provider behavior are unchanged. Only select a model that the configured account supports.

## Verification and release

Run the existing CI workflow, including test/portfolio.test.js, production/staging dry-run bundles and Workers smoke tests. Before production rollout, verify actual Google and publishing integrations, and inspect the new dashboard at mobile and desktop widths. This change adds no migrations or external services. Revert the release commit to roll back. Durable Object point-in-time recovery and snapshot export remain existing mechanisms; off-platform scheduled backups require an independently configured destination.
