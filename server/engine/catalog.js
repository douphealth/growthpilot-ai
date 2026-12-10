/**
 * Curated launch / listing platforms. All are manual submissions: each platform has its
 * own account, review queue and rules, so the system prepares the listing and a human submits it.
 * Prior values (0..1) are heuristic starting points, labelled as such in the UI — they are
 * replaced by measured channel performance once results exist.
 */
export const PLATFORMS = [
  {
    id: 'producthunt', name: 'Product Hunt', url: 'https://www.producthunt.com/launch', types: ['saas', 'tool', 'app', 'open_source'],
    prior: { audience: 0.85, credibility: 0.85, ai: 0.55 }, risk: 0.15,
    rules: ['Launch a product once per meaningful release', 'Never ask for upvotes or use vote rings', 'Prepare a maker comment explaining why you built it'],
  },
  {
    id: 'betalist', name: 'BetaList', url: 'https://betalist.com/submit', types: ['saas', 'app', 'tool'],
    prior: { audience: 0.45, credibility: 0.55, ai: 0.3 }, risk: 0.15, rules: ['Early-stage startups only', 'Review queue can take weeks'],
  },
  {
    id: 'indiehackers', name: 'Indie Hackers (product page)', url: 'https://www.indiehackers.com/products', types: ['saas', 'tool', 'app'],
    prior: { audience: 0.5, credibility: 0.6, ai: 0.45 }, risk: 0.2, rules: ['Share genuine milestones and lessons; pure ads get removed'],
  },
  {
    id: 'alternativeto', name: 'AlternativeTo', url: 'https://alternativeto.net/', types: ['saas', 'tool', 'app', 'open_source'],
    prior: { audience: 0.6, credibility: 0.7, ai: 0.6 }, risk: 0.1, rules: ['List as an alternative only to products you genuinely replace', 'Do not post fake likes or reviews'],
  },
  {
    id: 'saashub', name: 'SaaSHub', url: 'https://www.saashub.com/', types: ['saas', 'tool', 'app'],
    prior: { audience: 0.4, credibility: 0.55, ai: 0.5 }, risk: 0.1, rules: ['Verify ownership of the listing'],
  },
  {
    id: 'g2', name: 'G2 (free vendor profile)', url: 'https://sell.g2.com/', types: ['saas'],
    prior: { audience: 0.6, credibility: 0.85, ai: 0.7 }, risk: 0.1, rules: ['Reviews must come from real users; incentives must follow G2 policy'],
  },
  {
    id: 'capterra', name: 'Capterra (free vendor listing)', url: 'https://www.capterra.com/vendors/', types: ['saas'],
    prior: { audience: 0.55, credibility: 0.8, ai: 0.6 }, risk: 0.1, rules: ['Business software only'],
  },
  {
    id: 'devhunt', name: 'DevHunt', url: 'https://devhunt.org/', types: ['tool', 'open_source', 'saas'], technicalOnly: true,
    prior: { audience: 0.35, credibility: 0.5, ai: 0.35 }, risk: 0.15, rules: ['Developer tools only'],
  },
  {
    id: 'openalternative', name: 'OpenAlternative', url: 'https://openalternative.co/submit', types: ['open_source'],
    prior: { audience: 0.35, credibility: 0.55, ai: 0.45 }, risk: 0.1, rules: ['Open-source projects only'],
  },
  {
    id: 'theresanaiforthat', name: "There's An AI For That", url: 'https://theresanaiforthat.com/', types: ['saas', 'tool', 'app'], aiOnly: true,
    prior: { audience: 0.6, credibility: 0.55, ai: 0.5 }, risk: 0.15, rules: ['AI products only'],
  },
  {
    id: 'futurepedia', name: 'Futurepedia', url: 'https://www.futurepedia.io/submit-tool', types: ['saas', 'tool', 'app'], aiOnly: true,
    prior: { audience: 0.5, credibility: 0.5, ai: 0.45 }, risk: 0.15, rules: ['AI tools only'],
  },
  {
    id: 'medium_import', name: 'Medium (import story with canonical link)', url: 'https://medium.com/p/import', types: ['article', 'blog'],
    prior: { audience: 0.55, credibility: 0.6, ai: 0.5 }, risk: 0.1, rules: ['Use the import tool so the canonical link points to the original'],
  },
  {
    id: 'linkedin_article', name: 'LinkedIn article (republish)', url: 'https://www.linkedin.com/article/new/', types: ['article', 'blog', 'saas', 'service'],
    prior: { audience: 0.5, credibility: 0.6, ai: 0.4 }, risk: 0.15, rules: ['Post from your own profile; add a note pointing to the original'],
  },
];
