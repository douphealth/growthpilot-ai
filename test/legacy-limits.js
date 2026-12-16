// Tests that exercise one behaviour (approval sealing, rate limits, verification...) run with
// the permissive limits and channel lists the app used to default to, so the pacing governor,
// the per-site channel list and the waiting-work caps do not interfere with what they test.
// The governor and the channel list have their own tests (governance.test.js).
// Server modules are imported lazily: tests set their environment before the server loads.

export const LEGACY_LIMITS = {
  budgets: { llm_daily_usd: 5, max_actions_per_day: 20 },
  pacing: { per_site_per_week: 14, min_hours_between: 0, portfolio_per_day: 50 },
  value_bar: { money: 0, key_events: 0, sessions: 0 },
  rate_limits: {
    devto: { per_hour: 1, per_day: 3 },
    hashnode: { per_hour: 1, per_day: 3 },
    bluesky: { per_hour: 2, per_day: 8 },
    mastodon: { per_hour: 2, per_day: 8 },
    indexnow: { per_hour: 10, per_day: 50 },
  },
  autopilot: { base_interval_hours: 24, max_actions_per_cycle: 3, max_manual_tasks_per_cycle: 5, max_pending_approvals: 10, max_pending_manual: 15 },
};

/** Applies the legacy limits through the real settings code (validation included). */
export async function useLegacyLimits() {
  const { updateSettings } = await import('../server/settings.js');
  updateSettings(LEGACY_LIMITS);
}

/** Every channel on for every site (or the given ones). */
export async function allChannels(q, siteId = null) {
  const { ALL_CHANNELS } = await import('../server/engine/fit.js');
  if (siteId == null) q.run('UPDATE sites SET channel_fit = ?', JSON.stringify(ALL_CHANNELS));
  else q.run('UPDATE sites SET channel_fit = ? WHERE id = ?', JSON.stringify(ALL_CHANNELS), siteId);
}

/**
 * For test files that insert sites directly: legacy limits, and every new site gets every
 * channel (a test-database trigger, so each insert helper need not know about channel lists).
 */
export async function legacyWorkspace(q) {
  const { ALL_CHANNELS } = await import('../server/engine/fit.js');
  await useLegacyLimits();
  q.run('DROP TRIGGER IF EXISTS test_all_channels');
  q.run(`CREATE TRIGGER test_all_channels AFTER INSERT ON sites WHEN NEW.channel_fit IS NULL
         BEGIN UPDATE sites SET channel_fit = '${JSON.stringify(ALL_CHANNELS)}' WHERE id = NEW.id; END`);
}
