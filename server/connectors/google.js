import { http } from '../lib/http.js';
import { config } from '../config.js';
import { mergeSecret } from '../integrations.js';

const SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly', 'https://www.googleapis.com/auth/analytics.readonly'];
export const googleRedirectUri = () => `${config.publicUrl}/api/oauth/google/callback`;

export const google = {
  id: 'google',
  name: 'Google Search Console + GA4',
  category: 'analytics',
  oauth: true,
  description: 'Read-only OAuth access to Search Console performance and GA4 traffic, conversions and revenue (UTM attribution).',
  docsUrl: 'https://developers.google.com/webmaster-tools/v1/api_reference_index',
  fields: [
    { key: 'clientId', label: 'OAuth client ID', type: 'text', required: true, help: 'Google Cloud console → Credentials → OAuth client (Web application). Enable the Search Console API, Analytics Data API and Analytics Admin API.' },
    { key: 'clientSecret', label: 'OAuth client secret', type: 'password', secret: true, required: true },
  ],
  authUrl(cfg, state) {
    const p = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: googleRedirectUri(),
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
  },
  async exchangeCode(cfg, code) {
    const res = (await http('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: googleRedirectUri(), grant_type: 'authorization_code' }).toString(),
    })).json();
    if (!res.refresh_token) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and connect again.');
    return { refreshToken: res.refresh_token, accessToken: res.access_token, accessTokenExp: Date.now() + (res.expires_in - 60) * 1000 };
  },
  async accessToken(integ) {
    const cfg = integ.config;
    if (!cfg.refreshToken) throw Object.assign(new Error('Google is not connected yet — click Connect on the integration.'), { permanent: true });
    if (cfg.accessToken && cfg.accessTokenExp > Date.now()) return cfg.accessToken;
    const res = (await http('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: cfg.refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'refresh_token' }).toString(),
      retries: 2,
    })).json();
    const patch = { accessToken: res.access_token, accessTokenExp: Date.now() + (res.expires_in - 60) * 1000 };
    if (integ.id) mergeSecret(integ.id, patch);
    Object.assign(cfg, patch);
    return res.access_token;
  },
  async api(integ, url, opts = {}) {
    const token = await this.accessToken(integ);
    return (await http(url, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${token}` }, retries: opts.retries ?? 2, timeoutMs: 60000, signal: opts.signal })).json();
  },
  async test(cfg, integ) {
    if (!cfg.refreshToken) return 'Credentials saved. Click "Connect Google account" to authorize read-only access.';
    const sites = await this.listGscSites(integ);
    const props = await this.listGa4Properties(integ);
    return `Connected — ${sites.length} Search Console properties, ${props.length} GA4 properties`;
  },
  async listGscSites(integ) {
    const r = await this.api(integ, 'https://www.googleapis.com/webmasters/v3/sites');
    return (r.siteEntry || []).filter((s) => s.permissionLevel !== 'siteUnverifiedUser').map((s) => s.siteUrl);
  },
  async listGa4Properties(integ) {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 10; i++) {
      const r = await this.api(integ, `https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ''}`);
      for (const a of r.accountSummaries || []) for (const p of a.propertySummaries || []) out.push({ property: p.property, name: `${a.displayName} › ${p.displayName}` });
      if (!r.nextPageToken) break;
      pageToken = r.nextPageToken;
    }
    return out;
  },
  async gscQuery(integ, siteUrl, body, signal) {
    return this.api(integ, `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, { method: 'POST', json: body, signal });
  },
  async inspectUrl(integ, property, url, signal) {
    return this.api(integ, 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', { method:'POST', json:{ inspectionUrl:url, siteUrl:property, languageCode:'en-US' }, signal, retries:0 });
  },
  async ga4Report(integ, property, body, signal) {
    return this.api(integ, `https://analyticsdata.googleapis.com/v1beta/${property}:runReport`, { method: 'POST', json: body, signal });
  },
};
