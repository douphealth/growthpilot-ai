import { devto, hashnode, bluesky, mastodon, indexnow } from './publishing.js';
import { anthropic, openaiCompatible, openai, perplexity, brave, github, reddit, stackexchange } from './data.js';
import { google } from './google.js';

export const CONNECTORS = { anthropic, openai_compatible: openaiCompatible, google, devto, hashnode, bluesky, mastodon, indexnow, brave, github, reddit, stackexchange, openai, perplexity };

/** Connectors that can execute (publish/submit) without a human. */
export const PUBLISHING_CONNECTORS = Object.values(CONNECTORS).filter((c) => typeof c.publish === 'function').map((c) => c.id);

export function connectorCatalog() {
  return Object.values(CONNECTORS).map((c) => ({
    id: c.id,
    name: c.name,
    category: c.category,
    description: c.description,
    docsUrl: c.docsUrl,
    oauth: Boolean(c.oauth),
    publishes: typeof c.publish === 'function',
    fields: c.fields.map(({ key, label, type, secret, required, help, placeholder, default: def, generate }) => ({ key, label, type, secret: Boolean(secret), required: Boolean(required), help, placeholder, default: def, generate })),
  }));
}
