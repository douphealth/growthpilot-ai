import crypto from 'node:crypto';

/**
 * Minimal S3-compatible client (AWS Signature V4, path-style URLs) for backups: put, get, list
 * and delete objects. Works with Cloudflare R2, AWS S3, Backblaze B2, MinIO and others.
 * Uses plain fetch: the endpoint comes from the operator's configuration, not from user input.
 */
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function s3Client({ endpoint, bucket, region = 'auto', accessKeyId, secretAccessKey, fetchImpl = fetch }) {
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('S3 backup destination is missing endpoint, bucket or keys');
  const base = new URL(endpoint);

  async function request(method, key, { body, query = {}, timeoutMs = 60_000 } = {}) {
    const path = `/${enc(bucket)}${key ? `/${key.split('/').map(enc).join('/')}` : ''}`;
    const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amzDate.slice(0, 8);
    const payloadHash = sha256(body ?? '');
    const headers = { host: base.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    const signed = Object.keys(headers).sort();
    const canonical = [method, path, qs, signed.map((h) => `${h}:${headers[h]}\n`).join(''), signed.join(';'), payloadHash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
    const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 's3'), 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
    const { host: _host, ...sendHeaders } = headers;
    const res = await fetchImpl(`${base.origin}${path}${qs ? `?${qs}` : ''}`, {
      method,
      body,
      headers: { ...sendHeaders, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      const text = await res.text().catch(() => '');
      throw new Error(`S3 ${method} ${key || '(bucket)'} failed: HTTP ${res.status} ${text.match(/<Code>([^<]+)<\/Code>/)?.[1] || ''}`.trim());
    }
    return res;
  }

  return {
    kind: 's3',
    label: `${base.host}/${bucket}`,
    async put(key, bytes) { await request('PUT', key, { body: bytes }); },
    async get(key) { return Buffer.from(await (await request('GET', key)).arrayBuffer()); },
    async del(key) { await request('DELETE', key); },
    async list(prefix) {
      const xml = await (await request('GET', '', { query: { 'list-type': '2', prefix } })).text();
      return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, '&')).sort();
    },
  };
}
