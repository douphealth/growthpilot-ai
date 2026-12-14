import { q, tx, meta } from '../db.js';
import { canonicalUrl } from '../lib/text.js';
import { addSites } from './analyze.js';
import { enqueue } from '../jobs/queue.js';
import { setAutopilot } from './autopilot.js';

// Source: douphealth/alexios-portfolio/src/data/portfolio.ts at 03d44af.
// Public growth properties only; exclude Signalroom, internal tooling and preview aliases.
export const PORTFOLIO = Object.freeze([
  {
    "name": "GearUpToFit",
    "url": "https://gearuptofit.com/",
    "group": "Core websites"
  },
  {
    "name": "Affiliate Marketing for Success",
    "url": "https://affiliatemarketingforsuccess.com/",
    "group": "Core websites"
  },
  {
    "name": "FrenchyFab",
    "url": "https://frenchyfab.com/",
    "group": "Core websites"
  },
  {
    "name": "Efficient GPT Prompts",
    "url": "https://efficientgptprompts.com/",
    "group": "Core websites"
  },
  {
    "name": "Plantastic Haven",
    "url": "https://plantastichaven.com/",
    "group": "Core websites"
  },
  {
    "name": "Mystical Digits",
    "url": "https://mysticaldigits.com/",
    "group": "Core websites"
  },
  {
    "name": "Mice Gone Guide",
    "url": "https://micegoneguide.com/",
    "group": "Core websites"
  },
  {
    "name": "GearUpToGrow",
    "url": "https://gearuptogrow.com/",
    "group": "Core websites"
  },
  {
    "name": "ImageAlchemy",
    "url": "https://imagealchemy.app/",
    "group": "Core websites"
  },
  {
    "name": "OpenClaw Skills Hub",
    "url": "https://openclaw-skillshub.com/",
    "group": "Core websites"
  },
  {
    "name": "Stain Solver",
    "url": "https://stainsolver.shop/",
    "group": "New products"
  },
  {
    "name": "TenderAtlas",
    "url": "https://tenderatlas.shop/",
    "group": "New products"
  },
  {
    "name": "SolarPayback",
    "url": "https://solarpayback.shop/",
    "group": "New products"
  },
  {
    "name": "Check The Tag",
    "url": "https://checkthetag.shop/",
    "group": "New products"
  },
  {
    "name": "STOP THAT!",
    "url": "https://stopthat.shop/",
    "group": "New products"
  },
  {
    "name": "CabinVolt",
    "url": "https://cabinvolt.shop/",
    "group": "New products"
  },
  {
    "name": "BuyOnce",
    "url": "https://buyonce.site/",
    "group": "New products"
  },
  {
    "name": "Fix or Refund?",
    "url": "https://fixorrefund.shop/",
    "group": "New products"
  },
  {
    "name": "BorderCover Atlas",
    "url": "https://bordercover.shop/",
    "group": "New products"
  },
  {
    "name": "Offramp",
    "url": "https://offramp-xkm.pages.dev/",
    "group": "New products"
  },
  {
    "name": "Borderwise",
    "url": "https://borderwise.online/",
    "group": "New products"
  }
]);
const SEED_KEY = 'portfolio_seed_alexios_v1';
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/** Atomic, additive, one-time initialization after authentication. No network or jobs.
 * Existing settings, aliases and deleted preset sites are respected. */
export function ensurePortfolio(preset) {
  if (preset !== 'alexios' || meta.get(SEED_KEY)) return 0;
  return tx(() => {
    if (meta.get(SEED_KEY)) return 0;
    const known = new Set(q.all('SELECT url FROM sites').map(s => canonicalUrl(s.url)));
    let added = 0;
    for (const entry of PORTFOLIO) {
      const key = canonicalUrl(entry.url);
      if (known.has(key)) continue;
      const [r] = addSites([entry.url]);
      if (r.error || !r.id) throw new Error(r.error || 'Portfolio insert failed');
      if (r.created) { q.run('UPDATE sites SET name = ? WHERE id = ?', entry.name, r.id); added++; }
      known.add(key);
    }
    meta.set(SEED_KEY, '1');
    return added;
  });
}
export function portfolioBatch(ids, action) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 ||
      ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw bad('Select 1–200 valid sites');
  if (!['scan','measure','start','pause'].includes(action)) throw bad('Unknown portfolio action');
  return tx(() => {
    const sites = [...new Set(ids)].map(id => q.get('SELECT id, autopilot FROM sites WHERE id = ?', id));
    if (sites.some(s => !s)) throw bad('A selected site no longer exists; refresh and try again', 404);
    return sites.map(s => {
      const id = s.id;
      if (action === 'start' || action === 'pause') {
        const on = action === 'start';
        if (Boolean(s.autopilot) === on) return { id, unchanged:true };
        setAutopilot(id,on);
        return { id, autopilot:on };
      }
      if (action === 'scan') return { id, jobs:[enqueue('portfolio_scan',{siteId:id},{siteId:id,dedupeKey:'portfolio-scan:'+id,maxAttempts:4})] };
      return { id, jobs:[
        enqueue('monitor_site',{siteId:id},{siteId:id,dedupeKey:'monitor:'+id,maxAttempts:3}),
        enqueue('visibility_run',{siteId:id},{siteId:id,dedupeKey:'visibility:'+id,maxAttempts:2}),
      ] };
    });
  });
}
/** Report actual observations, not modeled uplift. Avoid double-counting identical GSC properties. */
export function portfolioMetrics() {
  const day = n => new Date(Date.now()-n*86400000).toISOString().slice(0,10);
  const from=day(30), through=day(3);
  const search=new Map(q.all(`SELECT m.site_id, SUM(CASE WHEN m.metric='clicks' THEN m.value END) AS clicks,
      SUM(CASE WHEN m.metric='impressions' THEN m.value END) AS impressions,
      COUNT(DISTINCT CASE WHEN m.metric='clicks' THEN m.date END) AS days, MAX(m.date) AS latest
      FROM metrics m JOIN sites s ON s.id=m.site_id
      WHERE m.source='gsc' AND m.dim='' AND m.metric IN ('clicks','impressions') AND m.date BETWEEN ? AND ? AND s.gsc_property IS NOT NULL
      GROUP BY m.site_id`,from,through).map(r=>[r.site_id,r]));
  const ai=new Map(q.all(`SELECT site_id,SUM(samples) AS samples,SUM(cited) AS cited FROM visibility_runs
    WHERE created_at>=? AND samples>0 GROUP BY site_id`,new Date(Date.now()-30*86400000).toISOString()).map(r=>[r.site_id,r]));
  const links=new Map(q.all("SELECT site_id,COUNT(*) AS n FROM backlinks WHERE status='live' AND origin='action' GROUP BY site_id").map(r=>[r.site_id,r.n]));
  const opportunities=new Map(q.all("SELECT site_id,MAX(COALESCE(priority,score)) AS best_priority,COUNT(*) AS n FROM opportunities WHERE status='new' GROUP BY site_id").map(r=>[r.site_id,r]));
  return {from,through,sites:q.all('SELECT id,gsc_property FROM sites ORDER BY id').map(s=>({id:s.id,property:s.gsc_property,search:search.get(s.id)||null,ai:ai.get(s.id)||null,placed_links:links.get(s.id)||0,opportunities:opportunities.get(s.id)||null}))};
}
