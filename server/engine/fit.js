import { q, parseJson } from '../db.js';
import { latestAnalysis } from './analyze.js';

/**
 * Which channels suit a site's audience. A developer launch channel (Hacker News, GitHub
 * lists, DEV, Hashnode, launch directories) reaches no buyers for a gardening or pet site, so
 * channels are chosen per site instead of being implied by the site type.
 *
 * The owner can set the list per site (sites.channel_fit). Until then it is derived from the
 * analysis: a technical audience gets the developer channels; every other site gets the
 * general communities and its own social accounts. DEV/Hashnode syndication and IndexNow are
 * never on by default: syndication needs an explicit choice per site, and IndexNow belongs to
 * index-engine for the portfolio.
 */
export const ALL_CHANNELS = ['reddit', 'hackernews', 'stackexchange', 'github', 'devto', 'hashnode', 'bluesky', 'mastodon', 'directory', 'web', 'pinterest', 'shorts', 'facebook', 'quora'];

const TECHNICAL_TYPES = new Set(['saas', 'tool', 'app', 'open_source', 'docs']);
const GENERAL = ['reddit', 'web', 'bluesky', 'mastodon', 'pinterest', 'shorts', 'facebook', 'quora'];
const TECHNICAL = ['reddit', 'hackernews', 'stackexchange', 'github', 'bluesky', 'mastodon', 'directory', 'web', 'quora'];

export function isTechnical(analysis) {
  const a = analysis || {};
  return Boolean(a.technical) || TECHNICAL_TYPES.has(a.site_type);
}

export function defaultFit(analysis) {
  return isTechnical(analysis) ? [...TECHNICAL] : [...GENERAL];
}

/** { channels: Set, source: 'site' | 'default' } for a site row (or id). */
export function channelFit(site) {
  const row = typeof site === 'object' ? site : q.get('SELECT * FROM sites WHERE id = ?', site);
  if (!row) return { channels: new Set(), source: 'default' };
  const own = parseJson(row.channel_fit, null);
  if (Array.isArray(own)) return { channels: new Set(own.filter((c) => ALL_CHANNELS.includes(c))), source: 'site' };
  return { channels: new Set(defaultFit(latestAnalysis(row.id)?.data)), source: 'default' };
}

export function fits(site, channel) {
  return channelFit(site).channels.has(channel);
}

/** Saves the owner's list (validated); null returns the site to the derived default. */
export function setChannelFit(siteId, channels) {
  if (channels === null) {
    q.run('UPDATE sites SET channel_fit = NULL WHERE id = ?', siteId);
    return;
  }
  if (!Array.isArray(channels) || !channels.every((c) => ALL_CHANNELS.includes(c))) {
    throw Object.assign(new Error(`channels must be a list drawn from: ${ALL_CHANNELS.join(', ')}`), { status: 400 });
  }
  q.run('UPDATE sites SET channel_fit = ? WHERE id = ?', JSON.stringify([...new Set(channels)]), siteId);
}
