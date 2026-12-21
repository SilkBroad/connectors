// SPDX-License-Identifier: Apache-2.0
// Daily totals of what the public endpoints are used for: MCP calls, catalog reads, price checks, sales. Only totals are
// kept, in memory: no IP addresses, no search words, no payer addresses, no per-visitor records. A restart starts from zero.
//
// The report is encrypted to the operator's RSA key (--usage-key), because how much a shop is used is its operator's
// business. Format: { key, iv, data } in base64: a one-time AES-256-GCM key under RSA-OAEP (SHA-1), its IV, and the
// ciphertext with the tag at the end; the plaintext is { now, since, totals: { "<day> <what> <who>": count } }.
import { createCipheriv, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';

const SEARCH_BOTS = /googlebot|google-inspectiontool|bingbot|yandex|baiduspider|duckduckbot|applebot|naver|yeti\/|seznambot/i;
const AI_AGENTS = /gptbot|chatgpt|openai|oai-searchbot|claude|anthropic|perplexity|ccbot|bytespider|google-extended|meta-external|amazonbot|mistral/i;
const KEEP_DAYS = 14;

// Who asked. A browser says Mozilla and sends Sec-Fetch-Mode; everything unknown is a tool.
export function who(headers) {
  const agent = headers['user-agent'] ?? '';
  if (/^silkbroad-/.test(agent)) return 'own-probe';
  if (SEARCH_BOTS.test(agent)) return 'search-bot';
  if (AI_AGENTS.test(agent)) return 'ai';
  if (/^mozilla\//i.test(agent) && headers['sec-fetch-mode'] && !/bot|crawl|spider|headless/i.test(agent)) return 'person';
  return 'tool';
}

// What an MCP message and its answer count as, or '' for messages not worth counting.
export function mcpKind(message, answer) {
  if (message?.method === 'initialize') return 'mcp-connect';
  if (message?.method === 'tools/list') return 'mcp-tools-list';
  if (message?.method !== 'tools/call') return '';
  const hits = answer?.result?.structuredContent?.hits;
  return !hits ? 'mcp-search-refused' : hits.length > 0 ? 'mcp-search' : 'mcp-search-no-hits';
}

// What a request to a plain x402 URL counts as, from its answer.
export function callKind(method, headers, status) {
  if (method === 'OPTIONS') return '';
  const paying = method !== 'HEAD' && (headers['payment-signature'] !== undefined || headers['x-payment'] !== undefined);
  if (!paying) return status === 402 ? 'call-price' : 'call-unknown';
  return status === 200 ? 'call-answered' : status === 402 ? 'call-payment-refused' : 'call-failed';
}

// publicKey: base64 SPKI DER. Throws when it is not an RSA public key.
export function createUsage(publicKey) {
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'rsa') throw new Error('the usage key must be an RSA public key');
  const since = new Date().toISOString();
  const days = new Map();
  return {
    count(what, by) {
      if (!what) return;
      const day = new Date().toISOString().slice(0, 10);
      if (!days.has(day)) {
        days.set(day, new Map());
        while (days.size > KEEP_DAYS) days.delete(days.keys().next().value);
      }
      const name = `${what} ${by}`;
      days.get(day).set(name, (days.get(day).get(name) ?? 0) + 1);
    },
    totals() {
      return Object.fromEntries([...days].flatMap(([day, counts]) => [...counts].map(([name, n]) => [`${day} ${name}`, n])));
    },
    report() {
      const secret = randomBytes(32), iv = randomBytes(12);
      const aes = createCipheriv('aes-256-gcm', secret, iv);
      const text = JSON.stringify({ now: new Date().toISOString(), since, totals: this.totals() });
      const data = Buffer.concat([aes.update(text), aes.final(), aes.getAuthTag()]);
      return { key: publicEncrypt({ key, oaepHash: 'sha1' }, secret).toString('base64'), iv: iv.toString('base64'), data: data.toString('base64') };
    },
  };
}
