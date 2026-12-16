import crypto from 'node:crypto';
import { http, HttpError } from '../lib/http.js';
import { config } from '../config.js';
import { domainOf, matchesTarget } from '../lib/text.js';

const devtoHeaders = (cfg) => ({ 'api-key': cfg.apiKey, accept: 'application/vnd.forem.api-v1+json' });
const devtoTag = (t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30);

export const devto = {
  id: 'devto',
  name: 'DEV Community',
  category: 'publishing',
  channel: 'devto',
  description: 'Publish original articles to dev.to through the official Forem API (canonical URL set to your page).',
  docsUrl: 'https://developers.forem.com/api/v1',
  fields: [
    { key: 'apiKey', label: 'API key', type: 'password', secret: true, required: true, help: 'dev.to → Settings → Extensions → DEV Community API Keys' },
    { key: 'publishAsDraft', label: 'Create as draft (publish manually on dev.to)', type: 'boolean', default: true },
  ],
  async test(cfg) {
    const me = (await http(`${config.apiBase.devto}/users/me`, { headers: devtoHeaders(cfg) })).json();
    return `Authenticated as @${me.username}`;
  },
  async publish(cfg, c, { signal }) {
    const article = {
      title: c.title,
      body_markdown: c.body,
      published: !cfg.publishAsDraft,
      tags: (c.tags || []).map(devtoTag).filter(Boolean).slice(0, 4),
      description: c.description?.slice(0, 250),
    };
    if (c.canonical) article.canonical_url = c.canonical;
    const res = (await http(`${config.apiBase.devto}/articles`, { method: 'POST', headers: devtoHeaders(cfg), json: { article }, signal })).json();
    return {
      externalId: String(res.id),
      url: res.url,
      state: res.published ? 'published' : 'submitted',
      note: res.published ? 'Published on dev.to' : 'Created as a draft on dev.to — publish it there to go live',
    };
  },
  async verify(cfg, action) {
    let page = 1;
    for (; page <= 5; page++) {
      const list = (await http(`${config.apiBase.devto}/articles/me/all?per_page=100&page=${page}`, { headers: devtoHeaders(cfg) })).json();
      const art = list.find((a) => String(a.id) === String(action.external_id));
      if (art) return { exists: true, live: Boolean(art.published), url: art.url, checkHtml: Boolean(art.published) };
      if (list.length < 100) break;
    }
    return { exists: false, live: false };
  },
  /**
   * After an unclear publish result: looks for the article among this account's own articles
   * (same title, created after the attempt began). null means it is confirmed absent.
   */
  async findPublished(cfg, c, { since, signal }) {
    for (let page = 1; page <= 3; page++) {
      const list = (await http(`${config.apiBase.devto}/articles/me/all?per_page=100&page=${page}`, { headers: devtoHeaders(cfg), signal })).json();
      const hit = list.find((a) => a.title === c.title && Date.parse(a.created_at || a.published_at || 0) >= since);
      if (hit) return { externalId: String(hit.id), url: hit.url, state: hit.published ? 'published' : 'submitted' };
      if (list.length < 100) break;
    }
    return null;
  },
};

export const hashnode = {
  id: 'hashnode',
  name: 'Hashnode',
  category: 'publishing',
  channel: 'hashnode',
  description: 'Publish articles to your Hashnode publication via the official GraphQL API (original URL preserved).',
  docsUrl: 'https://apidocs.hashnode.com',
  fields: [
    { key: 'token', label: 'Personal access token', type: 'password', secret: true, required: true, help: 'hashnode.com/settings/developer' },
    { key: 'publicationId', label: 'Publication ID', type: 'text', required: true },
  ],
  async gql(cfg, query, variables, signal) {
    const res = (await http(config.apiBase.hashnode, { method: 'POST', headers: { authorization: cfg.token }, json: { query, variables }, signal })).json();
    if (res.errors?.length) throw new HttpError(`Hashnode: ${res.errors.map((e) => e.message).join('; ')}`, { status: 400 });
    return res.data;
  },
  async test(cfg) {
    const d = await this.gql(cfg, 'query { me { username } }');
    return `Authenticated as @${d.me.username}`;
  },
  async publish(cfg, c, { signal }) {
    const tags = (c.tags || []).slice(0, 5).map((t) => ({ slug: devtoTag(t), name: String(t).slice(0, 40) }));
    const d = await this.gql(
      cfg,
      'mutation P($input: PublishPostInput!) { publishPost(input: $input) { post { id url } } }',
      { input: { title: c.title, contentMarkdown: c.body, publicationId: cfg.publicationId, tags, originalArticleURL: c.canonical || undefined } },
      signal,
    );
    return { externalId: d.publishPost.post.id, url: d.publishPost.post.url, state: 'published' };
  },
  async verify(cfg, action) {
    const d = await this.gql(cfg, 'query Q($id: ID!) { post(id: $id) { id url } }', { id: action.external_id });
    return d.post ? { exists: true, live: true, url: d.post.url, checkHtml: true } : { exists: false, live: false };
  },
  async findPublished(cfg, c, { since, signal }) {
    const d = await this.gql(cfg, 'query Q($id: ObjectId!) { publication(id: $id) { posts(first: 20) { edges { node { id title url publishedAt } } } } }', { id: cfg.publicationId }, signal);
    const hit = (d.publication?.posts?.edges || []).map((e) => e.node).find((n) => n.title === c.title && Date.parse(n.publishedAt || 0) >= since);
    return hit ? { externalId: hit.id, url: hit.url, state: 'published' } : null;
  },
};

/** Builds UTF-8 byte offsets for a link facet (Bluesky rich text uses byte indices). */
function linkFacet(text, display, uri) {
  const start = text.lastIndexOf(display);
  if (start < 0) return [];
  const byteStart = Buffer.byteLength(text.slice(0, start), 'utf8');
  return [{ index: { byteStart, byteEnd: byteStart + Buffer.byteLength(display, 'utf8') }, features: [{ $type: 'app.bsky.richtext.facet#link', uri }] }];
}

export const bluesky = {
  id: 'bluesky',
  name: 'Bluesky',
  category: 'publishing',
  channel: 'bluesky',
  description: 'Post to your own Bluesky account (AT Protocol) and search Bluesky for brand mentions.',
  docsUrl: 'https://docs.bsky.app',
  fields: [
    { key: 'handle', label: 'Handle', type: 'text', required: true, placeholder: 'you.bsky.social' },
    { key: 'appPassword', label: 'App password', type: 'password', secret: true, required: true, help: 'Settings → Privacy and security → App passwords' },
    { key: 'service', label: 'PDS service URL', type: 'url', default: 'https://bsky.social' },
    { key: 'allowPrivate', label: 'Self-hosted on a private network (allow http and private addresses)', type: 'boolean', default: false },
  ],
  async session(cfg, signal) {
    return (await http(`${cfg.service}/xrpc/com.atproto.server.createSession`, { allowPrivate: cfg.allowPrivate === true, credentialed: true, method: 'POST', json: { identifier: cfg.handle, password: cfg.appPassword }, signal, retries: 1 })).json();
  },
  async test(cfg) {
    const s = await this.session(cfg);
    return `Authenticated as @${s.handle}`;
  },
  /** Real reach of the account, recorded on each connection test and used as its audience. */
  async followers(cfg) {
    const s = await this.session(cfg);
    const p = (await http(`${cfg.service}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(s.did)}`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${s.accessJwt}` } })).json();
    return Number(p.followersCount) || 0;
  },
  async publish(cfg, c, { signal }) {
    const s = await this.session(cfg, signal);
    const display = c.displayLink || domainOf(c.link);
    const text = c.body.includes(display) ? c.body : `${c.body}\n\n${display}`;
    const record = {
      $type: 'app.bsky.feed.post',
      text,
      createdAt: new Date().toISOString(),
      facets: linkFacet(text, display, c.link),
      langs: ['en'],
      embed: { $type: 'app.bsky.embed.external', external: { uri: c.link, title: (c.title || '').slice(0, 300), description: (c.description || '').slice(0, 1000) } },
    };
    const res = (await http(`${cfg.service}/xrpc/com.atproto.repo.createRecord`, { allowPrivate: cfg.allowPrivate === true,
      method: 'POST', headers: { authorization: `Bearer ${s.accessJwt}` }, json: { repo: s.did, collection: 'app.bsky.feed.post', record }, signal,
    })).json();
    const rkey = res.uri.split('/').pop();
    return { externalId: res.uri, url: `https://bsky.app/profile/${s.handle}/post/${rkey}`, state: 'submitted' };
  },
  async verify(cfg, action, { domain, targets = [] }) {
    const s = await this.session(cfg);
    const res = (await http(`${cfg.service}/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(action.external_id)}`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${s.accessJwt}` } })).json();
    const post = res.posts?.[0];
    if (!post) return { exists: false, live: false };
    const uris = [
      ...(post.record?.facets || []).flatMap((f) => f.features.map((x) => x.uri)),
      post.record?.embed?.external?.uri,
    ].filter(Boolean);
    const link = uris.find((u) => matchesTarget(u, targets)) || uris.find((u) => domainOf(u) === domain);
    const exact = Boolean(link) && matchesTarget(link, targets);
    return { exists: true, live: true, url: action.external_url, linkFound: exact, domainOnly: Boolean(link) && !exact, link: link ? { href: link, rel: 'social' } : null };
  },
  async findPublished(cfg, c, { since, signal }) {
    const s = await this.session(cfg, signal);
    const feed = (await http(`${cfg.service}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(s.did)}&limit=50&filter=posts_no_replies`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${s.accessJwt}` }, signal })).json().feed || [];
    const body = c.body.trim().slice(0, 200);
    const hit = feed.map((f) => f.post).find((p) => p?.author?.did === s.did && Date.parse(p.record?.createdAt || 0) >= since
      && (String(p.record?.text || '').startsWith(body) || p.record?.embed?.external?.uri === c.link));
    return hit ? { externalId: hit.uri, url: `https://bsky.app/profile/${s.handle}/post/${hit.uri.split('/').pop()}`, state: 'submitted' } : null;
  },
  async searchPosts(cfg, query, signal) {
    const s = await this.session(cfg, signal);
    return (await http(`${cfg.service}/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(query)}&limit=25&sort=latest`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${s.accessJwt}` }, signal })).json().posts || [];
  },
};

export const mastodon = {
  id: 'mastodon',
  name: 'Mastodon',
  category: 'publishing',
  channel: 'mastodon',
  description: 'Post statuses to your Mastodon account (idempotent API) and search for mentions.',
  docsUrl: 'https://docs.joinmastodon.org/methods/statuses/',
  fields: [
    { key: 'instanceUrl', label: 'Instance URL', type: 'url', required: true, placeholder: 'https://mastodon.social' },
    { key: 'accessToken', label: 'Access token', type: 'password', secret: true, required: true, help: 'Preferences → Development → New application (scopes: read, write:statuses)' },
    { key: 'allowPrivate', label: 'Self-hosted on a private network (allow http and private addresses)', type: 'boolean', default: false },
  ],
  base: (cfg) => cfg.instanceUrl.replace(/\/$/, ''),
  async test(cfg) {
    const me = (await http(`${this.base(cfg)}/api/v1/accounts/verify_credentials`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${cfg.accessToken}` } })).json();
    return `Authenticated as @${me.acct}`;
  },
  async followers(cfg) {
    const me = (await http(`${this.base(cfg)}/api/v1/accounts/verify_credentials`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${cfg.accessToken}` } })).json();
    return Number(me.followers_count) || 0;
  },
  async publish(cfg, c, { signal, idempotencyKey }) {
    const status = c.body.includes(c.link) ? c.body : `${c.body}\n\n${c.link}`;
    // Mastodon honours Idempotency-Key, so retrying after a network error cannot double-post.
    const res = (await http(`${this.base(cfg)}/api/v1/statuses`, { allowPrivate: cfg.allowPrivate === true,
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.accessToken}`, 'idempotency-key': idempotencyKey || crypto.randomUUID() },
      json: { status, visibility: 'public', language: 'en' },
      signal,
      retries: 2,
    })).json();
    return { externalId: res.id, url: res.url, state: 'submitted', idempotentRetry: true };
  },
  async verify(cfg, action, { domain, targets = [] }) {
    try {
      const st = (await http(`${this.base(cfg)}/api/v1/statuses/${action.external_id}`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${cfg.accessToken}` } })).json();
      const hrefs = [...String(st.content).matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
      const link = hrefs.find((h) => matchesTarget(h, targets)) || hrefs.find((h) => domainOf(h) === domain);
      const exact = Boolean(link) && matchesTarget(link, targets);
      return { exists: true, live: true, url: st.url, linkFound: exact, domainOnly: Boolean(link) && !exact, link: link ? { href: link, rel: 'social' } : null };
    } catch (err) {
      if (err.status === 404) return { exists: false, live: false };
      throw err;
    }
  },
  async findPublished(cfg, c, { since, signal }) {
    const auth = { authorization: `Bearer ${cfg.accessToken}` };
    const me = (await http(`${this.base(cfg)}/api/v1/accounts/verify_credentials`, { allowPrivate: cfg.allowPrivate === true, headers: auth, signal })).json();
    const list = (await http(`${this.base(cfg)}/api/v1/accounts/${me.id}/statuses?limit=40&exclude_replies=true&exclude_reblogs=true`, { allowPrivate: cfg.allowPrivate === true, headers: auth, signal })).json();
    const hit = list.find((st) => Date.parse(st.created_at) >= since && String(st.content).includes(c.link.replace(/&/g, '&amp;')));
    return hit ? { externalId: hit.id, url: hit.url, state: 'submitted' } : null;
  },
  async searchStatuses(cfg, query, signal) {
    const res = (await http(`${this.base(cfg)}/api/v2/search?q=${encodeURIComponent(query)}&type=statuses&limit=20`, { allowPrivate: cfg.allowPrivate === true, headers: { authorization: `Bearer ${cfg.accessToken}` }, signal })).json();
    return res.statuses || [];
  },
};

export const indexnow = {
  id: 'indexnow',
  name: 'IndexNow',
  category: 'indexing',
  channel: 'indexnow',
  description: 'Notify participating search engines (Bing, Yandex, Seznam, Naver…) that a URL changed. Acceptance is not indexing.',
  docsUrl: 'https://www.indexnow.org/documentation',
  fields: [
    { key: 'key', label: 'IndexNow key', type: 'text', required: true, help: 'Host this key as https://your-domain/<key>.txt containing only the key.', generate: 'hex32' },
  ],
  async test(cfg) {
    if (!/^[a-zA-Z0-9-]{8,128}$/.test(cfg.key)) throw new Error('Key must be 8–128 characters of a-z, A-Z, 0-9 or "-"');
    return 'Key format valid. Each site must host the key file before submissions are accepted.';
  },
  async publish(cfg, c, { signal }) {
    const u = new URL(c.canonical);
    // Verify key file ownership first: submitting without it is rejected by the protocol.
    const keyUrl = `${u.origin}/${cfg.key}.txt`;
    let hosted = '';
    try {
      hosted = (await http(keyUrl, { publicOnly: true, signal, retries: 1 })).text.trim();
    } catch {
      hosted = '';
    }
    if (hosted !== cfg.key) {
      const err = new Error(`Key file not found at ${keyUrl}. Upload a text file containing only the key, then retry.`);
      err.permanent = true;
      throw err;
    }
    const res = await http(`${config.apiBase.indexnow}/indexnow`, {
      method: 'POST', json: { host: u.host, key: cfg.key, keyLocation: keyUrl, urlList: [c.canonical] }, signal, retries: 2,
    });
    return { externalId: `indexnow:${u.host}:${Date.now()}`, url: null, state: 'submitted', terminal: true, note: `Accepted by IndexNow (HTTP ${res.status}). Acceptance does not guarantee crawling or indexing.` };
  },
};
