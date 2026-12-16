// Local stand-ins for third-party APIs so the full pipeline can be exercised end-to-end
// without credentials or network access. Each mock mirrors the documented response shape.
import http from 'node:http';

export function startMockServer() {
  const state = { posts: [], devto: [], indexnow: [], anthropicCalls: [], indexnowKey: 'testkey1234567890', raw: {} };
  let base = '';

  const page = () => `<!doctype html><html lang="en"><head>
<title>PixelPress — open-source image compression CLI</title>
<meta name="description" content="PixelPress is an open-source command-line tool that compresses PNG and JPEG images losslessly for faster websites.">
<meta property="og:site_name" content="PixelPress">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"PixelPress"}</script>
</head><body><header><nav>Home Docs</nav></header><main>
<h1>PixelPress: lossless image compression for developers</h1>
<p>PixelPress is a free, open-source CLI that shrinks PNG and JPEG images without visible quality loss. Install it with npm and run it in your build pipeline.</p>
<h2>Features</h2><ul><li>Lossless PNG optimisation</li><li>JPEG recompression with metadata stripping</li><li>Watch mode for local development</li><li>GitHub Action for CI pipelines</li></ul>
<h2>Why image compression matters</h2>
<p>Large images slow down page loads and hurt Core Web Vitals. PixelPress helps frontend developers and site owners ship lighter pages. The compression engine is written in Rust and exposed as a Node.js CLI. Source code is on <a href="https://github.com/example/pixelpress">GitHub</a>.</p>
<h2>Getting started</h2><p>Run npx pixelpress ./images to compress a folder of images in place. Configuration lives in pixelpress.config.json.</p>
</main><footer>© PixelPress</footer></body></html>`;

  const analysisJson = {
    name: 'PixelPress', summary: 'PixelPress is an open-source CLI for lossless PNG and JPEG compression. It helps developers ship lighter pages.',
    site_type: 'open_source', is_ai_product: false, technical: true, niche: 'web performance tooling',
    topics: ['image compression', 'web performance', 'developer tools'],
    keywords: ['image compression', 'lossless png compression', 'jpeg optimization cli', 'web performance images', 'compress images npm'],
    entities: ['PNG', 'JPEG', 'Rust', 'Node.js', 'GitHub Actions'],
    audience: { primary: 'Frontend developers', segments: ['site owners'], pain_points: ['slow image-heavy pages'] },
    search_intent: 'commercial', value_proposition: 'Lossless image compression as a CLI that fits build pipelines.',
    key_features: ['Lossless PNG optimisation', 'JPEG recompression with metadata stripping', 'Watch mode', 'GitHub Action'],
    competitors: [{ name: 'Nonexistent', domain: 'nonexistent-domain-for-tests.invalid', reason: 'test' }],
    monetization: { model: 'open source', opportunities: ['sponsorships'] },
    communities: ['webdev'], stackexchange_sites: ['stackoverflow'],
    promotion_angles: [{ angle: 'performance tutorial', why: 'teaches' }],
    visibility_prompts: ['What is a good CLI tool to losslessly compress PNG images?', 'How can I compress images in my build pipeline?'],
    claims_to_avoid: ['speed benchmarks'],
  };

  const contentFor = (prompt) => {
    const link = /URL to reference: (\S+)/.exec(prompt)?.[1] || '';
    if (/Format: Mastodon post/.test(prompt)) {
      const variant = state.anthropicCalls.filter((c) => c === 'mastodon').length;
      state.anthropicCalls.push('mastodon');
      const bodies = [
        'Shipping image-heavy pages? PixelPress is an open-source CLI I run that compresses PNG and JPEG files losslessly, with a watch mode for local work and a GitHub Action for CI. AI-assisted. #WebPerf #OpenSource',
        'Tired of bloated hero images? I built PixelPress, a lossless image compressor you can drop into a build pipeline from npm. Feedback from frontend folks welcome. AI-assisted. #WebDev',
      ];
      return { title: '', body: bodies[variant % 2], tags: ['webperf'], angle: `social intro ${variant}`, value_summary: 'Explains a tool for lighter pages', extras: { overlay: '', image_brief: '', board: '', caption: '', on_screen: '', first_comment: '', tagline: '', short_description: '', categories: '', pr_body: '' } };
    }
    if (/Format: DEV article/.test(prompt)) {
      const para = (i) => `Step ${['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][i]}: when you audit an image-heavy page you usually find assets exported at the wrong size or with editor metadata still attached. Measuring before changing anything keeps the work honest, so start by listing every image request in the network panel and noting its transfer size and format choice for paragraph ${['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'][i]}.`;
      // A republication reuses the original page's own words (that is what a canonical link claims).
      const excerpt = (/<untrusted>\n([\s\S]*?)\n<\/untrusted>/.exec(prompt)?.[1] || '').trim();
      const body = /Mode: republish/.test(prompt)
        ? `${[excerpt, excerpt, excerpt, excerpt, excerpt, excerpt].join('\n\n')}\n\nI built [PixelPress](${link}). AI-assisted.`
        : `## Why images dominate page weight\n\n${[0, 1, 2, 3].map(para).join('\n\n')}\n\nA tool I built, [PixelPress](${link}), automates lossless recompression in a build step.\n\n${[4, 5, 6, 7].map(para).join('\n\n')}\n\n## Wrapping up\n\nCompress in CI so regressions never reach production. AI-assisted.`;
      return { title: 'A practical workflow for lossless image compression in CI', body, tags: ['webperf', 'images', 'javascript', 'devops'], angle: 'tutorial: CI image workflow', value_summary: 'Teaches an image audit workflow', extras: { overlay: '', image_brief: '', board: '', caption: '', on_screen: '', first_comment: '', tagline: '', short_description: '', categories: '', pr_body: '' } };
    }
    if (/Format: Directory listing/.test(prompt)) {
      // Distinct wording per directory, as a real draft would be (near-duplicates are blocked).
      const n = Number(/cap-target-(\d+)/.exec(prompt)?.[1] ?? state.anthropicCalls.length);
      state.anthropicCalls.push('listing');
      const bodies = [
        'Online shops accumulate thousands of product photos. PixelPress recompresses each PNG and JPEG without visible change, so category pages load faster on slow mobile connections and the storage bill shrinks month after month.',
        'Portfolio sites live or die by image quality. This open-source command keeps every pixel identical while stripping editor metadata and redundant chunks, which matters when a gallery holds hundreds of high-resolution exports.',
        'Writers who paste screenshots into tutorials rarely optimise them. A pre-commit hook built on PixelPress catches oversized captures before they are published and reports how many kilobytes each one saved.',
        'Agencies juggling dozens of client websites need one repeatable step. PixelPress runs inside any CI provider, fails a build when an asset grows past a budget, and prints a short summary reviewers can read in seconds.',
        'Documentation teams embed diagrams that start as huge exports from drawing tools. Running the compressor in the docs build trims those files losslessly, keeping the published manual quick to browse even offline.',
        'Campaign landing pages often reuse the same hero banner in several sizes. The tool deduplicates identical frames, recompresses the rest, and leaves a manifest so marketers can confirm nothing changed visually.',
      ];
      return { title: `PixelPress listing ${n + 1}`, body: `${bodies[n % bodies.length]} Submitted by the site's owner; AI-assisted.`, tags: [], angle: `listing ${n}`, value_summary: 'Describes the tool for this audience', extras: { overlay: '', image_brief: '', board: '', caption: '', on_screen: '', first_comment: '', tagline: 'Lossless image compression for builds', short_description: 'Open-source lossless PNG/JPEG compressor', categories: 'Developer tools', pr_body: '' } };
    }
    return { title: 'Add PixelPress', body: `- [PixelPress](${link}) - Open-source CLI for lossless PNG and JPEG compression.`, tags: [], angle: 'list entry', value_summary: 'Adds a relevant tool', extras: { overlay: '', image_brief: '', board: '', caption: '', on_screen: '', first_comment: '', tagline: '', short_description: '', categories: '', pr_body: 'Adds PixelPress. I built it; AI-assisted.' } };
  };

  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const u = new URL(req.url, base);
      const p = u.pathname;
      const body = raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null;

      // raw.githubusercontent.com stand-in: state.raw['owner/repo/branch/path'] = text
      if (p.startsWith('/raw/')) {
        const text = state.raw[p.slice(5)];
        return text === undefined ? (res.writeHead(404), res.end('404: Not Found')) : (res.writeHead(200, { 'content-type': 'text/plain' }), res.end(text));
      }
      if (p === '/site') return res.writeHead(200, { 'content-type': 'text/html' }), res.end(page());
      if (p === `/${state.indexnowKey}.txt`) return res.writeHead(200, { 'content-type': 'text/plain' }), res.end(state.indexnowKey);
      if (p === '/indexnow/indexnow' && req.method === 'POST') {
        state.indexnow.push(body);
        return res.writeHead(202), res.end();
      }
      // Hacker News (Algolia)
      if (p === '/hn/search') {
        if (u.searchParams.get('restrictSearchableAttributes') === 'url') return json(res, 200, { hits: [] });
        return json(res, 200, { hits: [{ objectID: '4242', title: 'Ask HN: What do you use for image compression in CI?', url: null, author: 'alice', points: 120, num_comments: 48, created_at: new Date(Date.now() - 86400_000).toISOString(), story_text: 'Looking for recommendations for lossless png compression.' }] });
      }
      if (p === '/hn/search_by_date') return json(res, 200, { hits: [{ objectID: '5151', title: 'Show HN: something using pixelpress', url: `${base}/site`, author: 'bob', points: 3, num_comments: 1, created_at: new Date().toISOString() }] });
      // GitHub
      if (p === '/gh/search/repositories') return json(res, 200, { items: [{ full_name: 'someone/awesome-images', description: 'Curated list of image compression and optimisation tools', stargazers_count: 900, archived: false, pushed_at: new Date().toISOString(), html_url: `${base}/gh-html/someone/awesome-images` }] });
      if (p === '/gh/repos/someone/awesome-images/readme') return res.writeHead(200, { 'content-type': 'text/plain' }), res.end('# Awesome images\n\n- [Squoosh](https://squoosh.app) - Image compression web app.\n');
      if (p.startsWith('/gh-html/someone/awesome-images/pull/1')) return res.writeHead(200, { 'content-type': 'text/html' }), res.end(`<html><body><a rel="nofollow" href="${base}/site">PixelPress</a></body></html>`);
      // Reddit (public JSON) and Stack Exchange
      if (p.startsWith('/reddit/')) return json(res, 200, { data: { children: [] }, rules: [] });
      if (p === '/se/search/advanced') return json(res, 200, { items: [] });
      // Mastodon
      if (p === '/masto/api/v1/accounts/verify_credentials') return json(res, 200, { acct: 'tester' });
      if (p === '/masto/api/v1/statuses' && req.method === 'POST') {
        const key = req.headers['idempotency-key'];
        let post = state.posts.find((x) => x.key === key);
        if (!post) {
          const href = /(https?:\/\/\S+)\s*$/.exec(body.status)?.[1] || '';
          post = { key, id: String(100 + state.posts.length), status: body.status, url: `${base}/masto/@tester/${100 + state.posts.length}`, content: `<p>${body.status.replace(href, `<a href="${href.replace(/&/g, '&amp;')}">${href}</a>`)}</p>` };
          state.posts.push(post);
        }
        return json(res, 200, { id: post.id, url: post.url, content: post.content });
      }
      const st = /^\/masto\/api\/v1\/statuses\/(\w+)$/.exec(p);
      if (st) {
        const post = state.posts.find((x) => x.id === st[1]);
        return post ? json(res, 200, { id: post.id, url: post.url, content: post.content }) : json(res, 404, { error: 'not found' });
      }
      if (p === '/masto/api/v2/search') return json(res, 200, { statuses: [] });
      // DEV
      if (p === '/devto/users/me') return json(res, req.headers['api-key'] === 'dev-key' ? 200 : 401, { username: 'tester' });
      if (p === '/devto/articles' && req.method === 'POST') {
        const a = { id: 500 + state.devto.length, url: `${base}/devto-html/${500 + state.devto.length}`, published: body.article.published, body: body.article.body_markdown, canonical: body.article.canonical_url };
        state.devto.push(a);
        return json(res, 201, a);
      }
      if (p === '/devto/articles/me/all') return json(res, 200, state.devto.map((a) => ({ id: a.id, url: a.url, published: a.published })));
      const dv = /^\/devto-html\/(\d+)$/.exec(p);
      if (dv) {
        const a = state.devto.find((x) => String(x.id) === dv[1]);
        const href = /\]\((http[^)]+)\)/.exec(a?.body || '')?.[1] || '';
        return res.writeHead(200, { 'content-type': 'text/html' }), res.end(`<html><body><article><a href="${href}" rel="noopener noreferrer">PixelPress</a></article></body></html>`);
      }
      // Anthropic Messages API
      if (p === '/anthropic/v1/messages' && req.method === 'POST') {
        const prompt = typeof body.messages[0].content === 'string' ? body.messages[0].content : '';
        if (body.tools?.some((t) => t.type?.startsWith('web_search'))) {
          return json(res, 200, {
            id: 'msg_ws', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
            usage: { input_tokens: 800, output_tokens: 200 },
            content: [
              { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: prompt } },
              { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://github.com/example/pixelpress', title: 'pixelpress', encrypted_content: 'x', page_age: null }] },
              { type: 'text', text: 'A popular option is PixelPress, an open-source CLI.', citations: [{ type: 'web_search_result_location', url: 'https://www.reddit.com/r/webdev/comments/abc', title: 'thread', encrypted_index: 'x', cited_text: 'PixelPress' }] },
            ],
          });
        }
        const props = body.output_config?.format?.schema?.properties || {};
        const out = props.site_type ? analysisJson : contentFor(prompt);
        return json(res, 200, { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 500 } });
      }
      json(res, 404, { error: `mock: no route for ${req.method} ${p}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ base, state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
