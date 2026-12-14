import { z } from 'zod';
import crypto from 'node:crypto';
import { q, now, parseJson } from '../db.js';
import { generateStructured, llmAvailable, LlmUnavailableError } from '../llm/index.js';
import { utmUrl, domainOf, truncate, canonicalUrl } from '../lib/text.js';
import { latestAnalysis } from './analyze.js';
import { checkQuality, qualityContext } from './quality.js';
import { pageFacts, templateDraft, NeedsWriterError } from './drafts.js';
import { inspectTarget, TargetNotReadyError } from './readiness.js';
import { logger } from '../lib/log.js';

/** Platform specifications: format, limits, link and disclosure policy, writing guidance. */
export const SPECS = {
  'devto:publish': {
    format: 'article', label: 'DEV article', minChars: 2500, maxChars: 24000, maxLinks: 3, maxHashtags: 0, utm: { medium: 'syndication' }, needsTitle: true, titleMax: 120,
    guidance: 'Markdown article that teaches something concrete and useful on its own (a how-to, walkthrough or lessons learned) related to the site. Mention and link the site naturally where relevant (at most 3 links). No markdown front matter. Return 4 lowercase tags.',
  },
  'hashnode:publish': {
    format: 'article', label: 'Hashnode article', minChars: 2500, maxChars: 24000, maxLinks: 3, maxHashtags: 0, utm: { medium: 'syndication' }, needsTitle: true, titleMax: 120,
    guidance: 'Markdown article that teaches something concrete and useful on its own. Mention and link the site naturally (at most 3 links). Return up to 5 tags.',
  },
  'bluesky:social': {
    format: 'post', label: 'Bluesky post', minChars: 60, maxChars: 260, countGraphemes: true, maxLinks: 0, noUrlInBody: true, maxHashtags: 2, utm: { medium: 'social' },
    guidance: 'One conversational post (max 260 characters) saying what the page offers and who it helps. Do NOT include any URL — the link card is attached automatically.',
  },
  'mastodon:social': {
    format: 'post', label: 'Mastodon post', minChars: 80, maxChars: 440, maxLinks: 0, noUrlInBody: true, maxHashtags: 3, utm: { medium: 'social' },
    guidance: 'One post (max 440 characters) with 1-3 relevant CamelCase hashtags at the end. Do NOT include a URL — it is appended automatically.',
  },
  'indexnow:indexing': { format: 'none', label: 'IndexNow ping', noGeneration: true, maxLinks: 1 },
  'reddit:community': {
    format: 'reddit_post', label: 'Reddit post', minChars: 300, maxChars: 4000, maxLinks: 1, maxHashtags: 0, disclosure: true, titleMax: 300, needsTitle: true, utm: null,
    guidance: 'A Reddit text post that is valuable even without clicking: share the problem, what you learned or built, and invite feedback. Plain, humble tone; first person as the creator; disclose that you made it. Include the link at most once, only if the subreddit rules allow it. Follow every listed rule.',
  },
  'reddit:discussion': {
    format: 'comment', label: 'Reddit reply', minChars: 150, maxChars: 2000, maxLinks: 1, maxHashtags: 0, disclosure: true, utm: null,
    guidance: 'A helpful reply that directly answers the thread. Mention the site only if it genuinely solves the asker\'s problem, with a disclosure ("I made this"). Offer other options too when fair.',
  },
  'hackernews:launch': {
    format: 'show_hn', label: 'Show HN', minChars: 300, maxChars: 2500, maxLinks: 0, maxHashtags: 0, titleMax: 80, titlePrefix: 'Show HN: ', needsTitle: true, utm: null,
    guidance: 'Title: "Show HN: <name> – <plain description>" (max 80 chars, no superlatives). Body: the first comment by the maker — why you built it, how it works technically, what is rough, and what feedback you want. No marketing speak, no links (the URL is the submission itself).',
  },
  'hackernews:link_submission': {
    format: 'hn_submission', label: 'HN submission', minChars: 0, maxChars: 1500, maxLinks: 0, maxHashtags: 0, titleMax: 80, needsTitle: true, utm: null,
    guidance: 'Title: the page\'s original title, max 80 chars, no editorializing. Body: optional short first comment adding context, or empty.',
  },
  'hackernews:discussion': {
    format: 'comment', label: 'HN comment', minChars: 150, maxChars: 1500, maxLinks: 1, maxHashtags: 0, disclosure: true, utm: null,
    guidance: 'A substantive, on-topic HN comment that adds technical insight to the discussion. Link the site only if directly relevant, with disclosure. No marketing language.',
  },
  'stackexchange:discussion': {
    format: 'answer', label: 'Stack Exchange answer', minChars: 400, maxChars: 6000, maxLinks: 1, maxHashtags: 0, disclosure: true, utm: null,
    guidance: 'A complete answer that solves the question on its own (code or steps where relevant). Link the site only as an optional extra resource, with explicit disclosure of affiliation.',
  },
  'github:listing': {
    format: 'list_entry', label: 'Awesome-list PR', minChars: 30, maxChars: 400, maxLinks: 1, maxHashtags: 0, utm: null, needsTitle: true, titleMax: 100,
    guidance: 'Body: exactly one list entry line matching the repository\'s existing format (example given), e.g. "- [Name](url) - Neutral one-sentence description." Title: the pull-request title "Add <Name>". Put the PR description in extras.pr_body explaining why it fits the list criteria.',
  },
  'directory:listing': {
    format: 'listing', label: 'Directory listing', minChars: 150, maxChars: 1500, maxLinks: 0, maxHashtags: 0, utm: null, needsTitle: true, titleMax: 60,
    guidance: 'Title: product name. Body: factual long description (what it does, who it is for, key features stated on the page). extras.tagline: max 60 chars; extras.short_description: max 260 chars; extras.categories: comma-separated categories.',
  },
  outreach: {
    format: 'email', label: 'Outreach email', minChars: 300, maxChars: 1400, maxLinks: 1, maxHashtags: 0, disclosure: true, utm: null, needsTitle: true, titleMax: 90,
    guidance: 'A short, personal email (90-180 words). Title = subject line. Reference their specific page, explain concisely why the resource is useful to THEIR readers, make one clear low-pressure ask, and end with a line offering to not contact them again. Disclose you are the creator.',
  },
};

export function specFor(channel, kind) {
  return SPECS[`${channel}:${kind}`] || (channel === 'web' ? SPECS.outreach : null) || SPECS[`${channel}:discussion`] || SPECS.outreach;
}

const GenSchema = z.object({
  title: z.string().describe('Title / subject / PR title; empty string when the format has none'),
  body: z.string(),
  tags: z.array(z.string()),
  angle: z.string().describe('Short label of the angle used, e.g. "tutorial: X", "maker story"'),
  value_summary: z.string().describe('One sentence: why this is useful to the audience even if they never click'),
  extras: z.object({
    tagline: z.string(),
    short_description: z.string(),
    categories: z.string(),
    pr_body: z.string(),
  }),
});

/** The page to link: the one that ranks for the thread's search query when there is one, else the site URL. */
export function targetPageFor(site, o) {
  const page = parseJson(o.details, {}).target_page;
  try {
    if (page && domainOf(page) === site.domain && /^https?:$/.test(new URL(page).protocol)) return page;
  } catch {
    // not a URL: fall back to the site
  }
  return site.url;
}

function linkFor(site, o, spec, page = targetPageFor(site, o)) {
  if (!spec.utm) return page;
  return utmUrl(page, { source: o.channel, medium: spec.utm.medium, campaign: 'growthpilot', content: `gp${crypto.randomUUID().replaceAll('-', '')}` });
}

/**
 * Canonical link for a republished article: the original page itself, and only when the
 * article genuinely republishes it. A new article is not a duplicate and gets none.
 */
export function canonicalFor(spec, o, facts) {
  return spec.format === 'article' && parseJson(o.details, {}).mode === 'syndicate' && facts?.url ? facts.url : null;
}

/** Meta shared by every draft: what it promotes and the exact page facts it was checked against. */
function draftMeta(spec, o, facts, a, extra) {
  return {
    tags: [], extras: {}, ...extra,
    canonical: canonicalFor(spec, o, facts),
    description: truncate(facts?.description || a.summary || '', 250),
    source: facts ? { url: facts.url, title: facts.title, description: facts.description, h1: facts.h1, headings: facts.headings, text: facts.text, fetched_at: facts.fetched_at, hash: facts.hash } : null,
  };
}

function buildPrompt({ site, o, spec, a, page, link, avoidAngles, winningAngles, feedback }) {
  const d = parseJson(o.details, {});
  const comp = parseJson(o.compliance, {});
  return `Write content for this promotion opportunity.

## The site (only use these facts)
Name: ${a.name}
Promoted page: ${page.url} — "${page.title}"${page.description ? `\nPage description: ${page.description}` : ''}
URL to reference: ${link}
Summary: ${a.summary}
Value proposition: ${a.value_proposition}
Audience: ${a.audience?.primary}; pain points: ${(a.audience?.pain_points || []).join('; ')}
Key features (from the page): ${(a.key_features || []).map((f) => `\n- ${f}`).join('')}
Claims to avoid: ${(a.claims_to_avoid || []).join('; ') || 'none listed'}
Excerpt of the promoted page (every figure, date or claim you use must appear here):
"""
${(page.text || '').slice(0, 6000)}
"""

## The opportunity
Platform: ${o.channel} (${o.kind})${o.target ? ` — ${o.target}` : ''}
Title: ${o.title}
${o.url ? `URL: ${o.url}` : ''}
${d.description ? `Description: ${d.description}` : ''}
${d.text ? `Thread text: ${d.text}` : ''}
${d.search_query ? `Search demand: people search Google for "${d.search_query.query}" and the site's page ${d.search_query.page} ranks around position ${d.search_query.position} for it. Answer the thread's question directly; the link points to that page. Do not describe that page beyond the facts above.` : ''}
${d.entry_format_example ? `Existing list entry format: ${d.entry_format_example}` : ''}
${d.mode === 'syndicate' ? 'Mode: republish/adapt the original page content as an article with the canonical link set to the original.' : ''}
${(comp.rules || []).length ? `Community rules (must follow):\n${comp.rules.map((r) => `- ${r}`).join('\n')}` : ''}
${(comp.notes || []).length ? `Compliance notes:\n${comp.notes.map((r) => `- ${r}`).join('\n')}` : ''}

## Format: ${spec.label}
${spec.guidance}
Limits: ${spec.minChars ? `min ${spec.minChars} ` : ''}max ${spec.maxChars} characters in body; at most ${spec.maxLinks} link(s) to the site; at most ${spec.maxHashtags ?? 0} hashtags.

## Rules
- Be genuinely useful to the audience; promotion is secondary to value.
- Never invent statistics, user counts, testimonials, awards, prices or features. Use only facts listed above.
- No hype words, no urgency tactics, no requests for upvotes/likes/shares, no fake personas — write as the site's creator.
- Do not repeat these angles already used: ${avoidAngles.length ? avoidAngles.join('; ') : 'none yet'}.
${winningAngles.length ? `- Angles that measurably performed well before: ${winningAngles.join('; ')}.` : ''}
- Use empty strings for extras that do not apply to this format.
${feedback ? `\n## Fix these problems from the previous draft\n${feedback}` : ''}`;
}

/** Generates (and quality-checks) content for an opportunity. Returns the content row id. */
export async function generateContent(opportunityId, { signal, createdBy = 'user' } = {}) {
  const o = q.get('SELECT * FROM opportunities WHERE id = ?', opportunityId);
  if (!o) throw Object.assign(new Error('Opportunity not found'), { permanent: true });
  const log = logger('content', { siteId: o.site_id });
  const site = q.get('SELECT * FROM sites WHERE id = ?', o.site_id);
  const analysis = latestAnalysis(o.site_id);
  if (!analysis) throw Object.assign(new Error('Analyze the site first'), { permanent: true });
  const a = analysis.data;
  const spec = specFor(o.channel, o.kind);
  const target = targetPageFor(site, o);
  const link = linkFor(site, o, spec, target);
  const ts = now();
  let checkedPage = analysis.page;
  if (createdBy === 'autopilot') {
    const readiness = await inspectTarget(target, { signal, indexing: o.kind === 'indexing', siteId:o.site_id });
    if (!readiness.allowed) throw new TargetNotReadyError(readiness.reason);
    checkedPage = readiness.page;
  }

  if (spec.noGeneration) {
    if(createdBy==='autopilot'){
      const existing=q.get("SELECT c.id FROM contents c WHERE c.opportunity_id=? AND c.status='approved' AND c.link_url=? AND NOT EXISTS(SELECT 1 FROM actions a WHERE a.content_id=c.id) ORDER BY c.id DESC LIMIT 1",o.id,target);
      if(existing)return existing.id;
    }
    const r = q.run('INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, angle, quality, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      o.site_id, o.id, o.channel, spec.format, 'IndexNow submission', target, target, 'indexing', { passed: true, score: 100, checks: [] }, 'approved', ts, ts);
    if(createdBy!=='autopilot')q.run(`UPDATE opportunities SET status = 'drafted', updated_at = ? WHERE id = ?`, ts, o.id);
    return Number(r.lastInsertRowid);
  }
  // Every draft is checked against the exact page it links to, not the site's home page.
  const facts = await pageFacts(target, checkedPage, { signal });
  signal?.throwIfAborted();
  // Resume a fresh, unadmitted automatic draft only if source facts and quality still match.
  if(createdBy==='autopilot'){
    const cached=q.get("SELECT * FROM contents c WHERE c.opportunity_id=? AND c.status='draft' AND c.updated_at>=? AND json_extract(c.meta,'$.created_by')='autopilot' AND NOT EXISTS(SELECT 1 FROM actions a WHERE a.content_id=c.id) ORDER BY c.id DESC LIMIT 1",o.id,new Date(Date.now()-6*3600000).toISOString());
    if(cached&&canonicalUrl(cached.link_url)===canonicalUrl(target)&&parseJson(cached.meta,{}).source?.hash===facts.hash){
      const check=checkQuality({title:cached.title,body:cached.body},spec,qualityContext(o.site_id,cached.id,{source:facts,strict:true}));
      if(check.passed)return cached.id;
    }
  }
  const qctx = qualityContext(o.site_id, null, { source: facts, strict: true });

  if (!llmAvailable()) {
    // No AI provider: fill only the formats whose content is the page's own facts.
    const t = templateDraft(spec, facts, { name: a.name || site.domain, link });
    if (!t || (spec.minChars && t.body.length < spec.minChars)) throw new NeedsWriterError(spec.label);
    const quality = checkQuality({ title: t.title, body: t.body }, spec, qctx);
    // A page-fact draft that fails a check (typically: the same text was already used) is not
    // saved as a blocked draft; the opportunity waits for a writer instead.
    if (!quality.passed) throw new NeedsWriterError(spec.label, `could not be drafted from page facts (${quality.checks.filter((x) => !x.ok && x.severity === 'block').map((x) => x.id).join(', ')})`);
    const meta = draftMeta(spec, o, facts, a, { tags: t.tags, extras: t.extras, created_by: createdBy, generator: 'template' });
    const r = q.run(
      'INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, angle, meta, quality, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      o.site_id, o.id, o.channel, spec.format, t.title || null, t.body, link, t.angle, meta, quality, 'draft', 'template', ts, ts,
    );
    if(createdBy!=='autopilot')q.run(`UPDATE opportunities SET status = 'drafted', updated_at = ? WHERE id = ? AND status = 'new'`, ts, o.id);
    return Number(r.lastInsertRowid);
  }

  const prevAngles = q.all('SELECT DISTINCT angle FROM contents WHERE site_id = ? AND channel = ? AND angle IS NOT NULL ORDER BY id DESC LIMIT 12', o.site_id, o.channel).map((r) => r.angle);
  const insights = parseJson(site.insights, []);
  const winningAngles = insights.filter((i) => i.type === 'angle' && i.direction === 'up').map((i) => i.subject).slice(0, 3);

  let feedback = '';
  let result;
  let quality;
  for (let attempt = 0; attempt < 2; attempt++) {
    result = await generateStructured({
      purpose: 'content',
      siteId: o.site_id,
      signal,
      system: 'You are a careful, honest growth writer. You write platform-native content that helps the reader first and follows each community\'s rules. You never fabricate facts or engagement, and you always disclose when the author created what is being shared.',
      prompt: buildPrompt({ site, o, spec, a, page: facts, link, avoidAngles: prevAngles, winningAngles, feedback }),
      schema: GenSchema,
      maxTokens: spec.format === 'article' ? 10000 : Math.max(1000, Math.ceil((spec.maxChars || 2500) / 2) + 600),
    });
    quality = checkQuality({ title: result.data.title, body: result.data.body }, spec, qctx);
    if (quality.passed) break;
    feedback = quality.checks.filter((c) => !c.ok).map((c) => `- ${c.message}`).join('\n');
    log.info(`Draft for opportunity #${o.id} failed quality checks; regenerating`, { failed: quality.checks.filter((c) => !c.ok).map((c) => c.id) });
  }

  signal?.throwIfAborted();
  const g = result.data;
  const status = quality.passed ? 'draft' : 'blocked';
  const meta = draftMeta(spec, o, facts, a, { tags: g.tags.slice(0, 5), value_summary: g.value_summary, extras: g.extras, created_by: createdBy, generator: 'ai' });
  const r = q.run(
    'INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, angle, meta, quality, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    o.site_id, o.id, o.channel, spec.format, g.title || null, g.body, link, g.angle, meta, quality, status, result.model, ts, ts,
  );
  if(createdBy!=='autopilot'||status==='blocked')q.run(`UPDATE opportunities SET status = 'drafted', updated_at = ? WHERE id = ? AND status = 'new'`, ts, o.id);
  const id = Number(r.lastInsertRowid);
  if (status === 'blocked') log.warn(`Content #${id} blocked by quality gates — needs human edits`, { contentId: id });
  else log.info(`Generated ${spec.label} #${id} (quality ${quality.score})`);
  return id;
}

/** Human-written content for an opportunity; goes through the same quality gates. */
export async function createManualContent(opportunityId, { title, body }, { signal } = {}) {
  const o = q.get('SELECT * FROM opportunities WHERE id = ?', opportunityId);
  if (!o) throw Object.assign(new Error('Opportunity not found'), { permanent: true });
  if (!String(body || '').trim()) throw Object.assign(new Error('Body is required'), { permanent: true });
  const site = q.get('SELECT * FROM sites WHERE id = ?', o.site_id);
  const analysis = latestAnalysis(o.site_id);
  const a = analysis?.data || {};
  const spec = specFor(o.channel, o.kind);
  const target = targetPageFor(site, o);
  const facts = await pageFacts(target, analysis?.page, { signal });
  signal?.throwIfAborted();
  const quality = checkQuality({ title, body }, spec, qualityContext(o.site_id, null, { source: facts }));
  const ts = now();
  const meta = draftMeta(spec, o, facts, a, { created_by: 'user', generator: 'human' });
  const r = q.run(
    'INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, angle, meta, quality, status, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    o.site_id, o.id, o.channel, spec.format, title || null, String(body), linkFor(site, o, spec, target), 'manual', meta, quality, quality.passed ? 'draft' : 'blocked', 'human', ts, ts,
  );
  q.run(`UPDATE opportunities SET status = 'drafted', updated_at = ? WHERE id = ? AND status = 'new'`, ts, o.id);
  return Number(r.lastInsertRowid);
}

/** Re-runs quality checks after a human edit. */
export function recheckContent(contentId) {
  const c = q.get('SELECT * FROM contents WHERE id = ?', contentId);
  return qualityOf(c, { title: c.title, body: c.body });
}

/** Quality checks for the exact text that would be published for content row `c`. */
export function qualityOf(c, { title, body }) {
  const o = c.opportunity_id ? q.get('SELECT channel, kind FROM opportunities WHERE id = ?', c.opportunity_id) : null;
  const spec = specFor(o?.channel ?? c.channel, o?.kind ?? 'discussion');
  if (spec.noGeneration) return { passed: true, score: 100, checks: [] };
  // Checked against the facts the draft was written from; machine-written text stays strict
  // even after a person edits it.
  const meta = parseJson(c.meta, {});
  return checkQuality({ title, body }, spec, qualityContext(c.site_id, c.id, { source: meta.source || null, strict: Boolean(c.model) && c.model !== 'human' }));
}
