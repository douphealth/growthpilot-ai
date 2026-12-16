import { q, now, parseJson } from '../db.js';

/**
 * Per-site settings for the channels GrowthPilot prepares work for but never posts to itself:
 * Pinterest boards, short-video accounts, Facebook groups (with each group's rules) and Quora.
 * Audience sizes are the owner's own numbers; an unknown size counts as no audience.
 */
export const NATIVE_CHANNELS = ['pinterest', 'shorts', 'facebook', 'quora'];
export const SELF_PROMO = ['allowed', 'limited', 'prohibited', 'unknown'];

const DEFAULTS = {
  pinterest: { followers: 0, boards: [] },
  shorts: { followers: 0, platforms: [] },
  facebook: { groups: [] },
  quora: { followers: 0 },
};

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const count = (v, label) => {
  const n = v === '' || v == null ? 0 : Number(v);
  if (!(Number.isInteger(n) && n >= 0 && n <= 1e9)) throw bad(`${label} must be a whole number`);
  return n;
};

export function getChannelSettings(siteId, channel) {
  const row = q.get('SELECT config FROM channel_settings WHERE site_id = ? AND channel = ?', siteId, channel);
  return { ...(DEFAULTS[channel] || {}), ...parseJson(row?.config, {}) };
}

export function allChannelSettings(siteId) {
  return Object.fromEntries(NATIVE_CHANNELS.map((c) => [c, getChannelSettings(siteId, c)]));
}

function validate(channel, cfg) {
  const c = cfg || {};
  if (channel === 'pinterest') {
    const boards = Array.isArray(c.boards) ? c.boards : [];
    if (boards.length > 50) throw bad('At most 50 boards');
    return {
      followers: count(c.followers, 'Monthly views'),
      boards: boards.map((b) => ({ name: str(b.name, 100), keywords: str(b.keywords, 300) })).filter((b) => b.name),
    };
  }
  if (channel === 'shorts') {
    const platforms = (Array.isArray(c.platforms) ? c.platforms : []).filter((p) => ['tiktok', 'youtube', 'instagram'].includes(p));
    return { followers: count(c.followers, 'Followers'), platforms };
  }
  if (channel === 'facebook') {
    const groups = Array.isArray(c.groups) ? c.groups : [];
    if (groups.length > 300) throw bad('At most 300 groups');
    return {
      groups: groups.map((g, i) => {
        const url = str(g.url, 300);
        if (url && !/^https:\/\/(www\.|m\.)?facebook\.com\/groups\//i.test(url)) throw bad(`Group ${i + 1}: the address must be a facebook.com/groups/ link`);
        const selfPromo = SELF_PROMO.includes(g.self_promo) ? g.self_promo : 'unknown';
        const every = g.every_days == null || g.every_days === '' ? 14 : Number(g.every_days);
        if (!(Number.isInteger(every) && every >= 7 && every <= 180)) throw bad(`Group ${i + 1}: post at most every 7 to 180 days`);
        return { name: str(g.name, 150), url, members: count(g.members, `Group ${i + 1} members`), rules: str(g.rules, 2000), self_promo: selfPromo, links_allowed: g.links_allowed === true, every_days: every };
      }).filter((g) => g.name && g.url),
    };
  }
  if (channel === 'quora') return { followers: count(c.followers, 'Followers') };
  throw bad(`No settings for ${channel}`);
}

export function saveChannelSettings(siteId, channel, cfg) {
  if (!NATIVE_CHANNELS.includes(channel)) throw bad(`No settings for ${channel}`);
  const clean = validate(channel, cfg);
  q.run(
    'INSERT INTO channel_settings (site_id, channel, config, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(site_id, channel) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at',
    siteId, channel, JSON.stringify(clean), now(),
  );
  return clean;
}
