/**
 * What an approval authorizes, and destinations that must be held. An approval covers one
 * exact payload sent from one exact connected account under one version of the channel
 * policy; if any of those changes, the action goes back for approval instead of being sent
 * from somewhere else.
 */
import crypto from 'node:crypto';
import { parseJson } from '../db.js';

/** Bump a connector's number when what it is allowed to send changes. */
export const POLICY_VERSION = { devto: 1, hashnode: 1, bluesky: 1, mastodon: 1, indexnow: 1 };

/** Identifies the account behind an integration: a different account or credential is a different binding. */
export function accountFingerprint(integ) {
  if (!integ) return null;
  const cfg = integ.config || {};
  const stable = Object.keys(cfg).sort().map((k) => [k, cfg[k]]);
  return crypto.createHash('sha256').update(`${integ.connector}|${integ.id ?? 'env'}|${JSON.stringify(stable)}`).digest('hex').slice(0, 16);
}

export function bindingFor({ connector, integ, contentId, sourceHash = null }) {
  return {
    connector,
    integration_id: integ?.id ?? null,
    account: accountFingerprint(integ),
    account_label: integ?.label || null,
    policy: POLICY_VERSION[connector] ?? 1,
    content_id: contentId,
    source_hash: sourceHash,
  };
}

/** Why the current account/policy no longer matches what was approved, or null. */
export function bindingMismatch(binding, { connector, integ }) {
  if (!binding) return 'This approval predates account binding';
  if (binding.connector !== connector) return 'The connector changed since approval';
  if (!integ) return 'The account this was approved for is no longer connected';
  if ((binding.integration_id ?? null) !== (integ.id ?? null)) return 'A different account is connected than the one approved';
  if (binding.account !== accountFingerprint(integ)) return 'The approved account\'s connection details changed';
  if (binding.policy !== (POLICY_VERSION[connector] ?? 1)) return 'The channel policy changed since approval';
  return null;
}

/**
 * A destination whose rules are unknown or forbid self-promotion is never prepared
 * automatically. Returns the reason, or null when it may proceed.
 */
export function rulesHold(o) {
  const comp = parseJson(o.compliance, {});
  const status = comp.rules_status
    || (comp.risk >= 0.9 ? 'prohibits' : o.channel === 'reddit' && o.kind === 'community' && !(comp.rules || []).length ? 'unknown' : null);
  if (status === 'prohibits') return 'Its rules prohibit self-promotion';
  if (status === 'unknown') return 'Its rules could not be read; check them yourself before posting';
  return null;
}
