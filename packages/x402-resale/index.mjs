#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Resells the whole public x402 market on SilkBroad. The catalog is every endpoint the x402 discovery lists know
// that takes Base mainnet USDC (catalog.mjs), refreshed on a timer; nobody picks entries by hand. Prices vary per
// endpoint, so the connector serves a ladder of fixed-price services, one per price in credits:
// x402/call-N-v1 sells any catalog endpoint whose price is N credits (1 credit = 1000 USDC atoms = $0.001):
//   N = ceil(upstream atoms / 1000) + margin
// Input { "resource": "<catalog id>", "input": { ... } }: input is the upstream's JSON body (POST) or query (GET).
// Output: the upstream's answer. The seller's wallet pays the upstream, never more than the buyer paid less the margin, and only
// after the buyer's payment settled (the node's --pay-settle-first).
//
// HTTP transport only (SilkBroad/spec spec/connectors.md), one connector base URL per price:
//   GET  /tier/N/describe, POST /tier/N/validate, POST /tier/N/run
//   GET  /catalog.json    the public catalog: id, service, price, method, description, example
//   GET  /offers.json     [{ url, offer }] for `silkbroad serve --connector-offers`
//   GET  /health
//   GET  /usage.json      encrypted daily totals of how the public endpoints are used (usage.mjs; --usage-key)
//   GET|POST /call/ID     the same entry as a plain x402 endpoint, no SilkBroad client needed (plain.mjs; --x402-url)
//   POST /mcp             read-only remote MCP server (streamable HTTP, JSON only): search_x402 over the catalog (mcp.mjs)
import { readFileSync, writeFileSync, renameSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createPublicClient, fallback, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { BASE_USDC, buildCatalog, sellerTag, SOURCES } from './catalog.mjs';
import { handleMcp } from './mcp.mjs';
import { payX402, quoteX402, UpstreamError } from './pay.mjs';
import { createPlain, facilitatorClient, openJournal } from './plain.mjs';
import { callKind, createUsage, mcpKind, who } from './usage.mjs';

export const MAX_BODY = 1024 * 1024 + 4096;
export const ATOMS_PER_CREDIT = 1000;
// The most a SilkBroad offer may promise (64 KiB); larger upstream answers fail the job, and the buyer is refunded.
export const MAX_OUTPUT_BYTES = 65536;
export const service = n => `x402/call-${n}-v1`;

// The reseller's state and the connector protocol answers, transport-free.
export function createReseller({ account, margin = 1, maxCredits = 50, catalog = null, catalogUrl, callUrl, fetch, log = () => {} }) {
  if (!Number.isSafeInteger(margin) || margin < 0) throw new Error('margin must be a whole number of credits >= 0');
  if (!Number.isSafeInteger(maxCredits) || maxCredits <= margin || maxCredits > 1000) throw new Error('max credits must be above the margin and at most 1000');
  let byId = new Map(), current = null;
  const priceOf = entry => Math.ceil(entry.atoms / ATOMS_PER_CREDIT) + margin;
  const tiers = Array.from({ length: maxCredits - margin }, (_, i) => margin + 1 + i);
  const r = {
    margin, maxCredits, tiers, callUrl,
    // Max upstream price the ladder can sell.
    maxAtoms: (maxCredits - margin) * ATOMS_PER_CREDIT,
    priceOf,
    setCatalog(next) {
      current = next;
      byId = new Map(next.entries.filter(e => priceOf(e) <= maxCredits).map(e => [e.id, e]));
    },
    get size() { return byId.size; },
    // Catalog entries (public fields) where every word of q is in the description, URL id, method or tier name,
    // in catalog order: most demanded first.
    search({ q = '', maxPrice = Infinity, limit = 20 } = {}) {
      const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [];
      for (const e of byId.values()) {
        const price = priceOf(e);
        if (!(price <= maxPrice)) continue;
        const hay = `${e.description ?? ''} ${e.id} ${e.method ?? ''} ${service(price)}`.toLowerCase();
        if (!words.every(w => hay.includes(w))) continue;
        hits.push({ id: e.id, service: service(price), price, method: e.method, description: e.description, ...(e.example ? { example: e.example } : {}), ...(e.buyers ? { buyers: e.buyers } : {}) });
        if (hits.length >= limit) break;
      }
      return hits;
    },
    get catalog() { return current; },
    publicCatalog() {
      return {
        updatedAt: current?.updatedAt ?? null, count: byId.size,
        sources: (current?.sources ?? []).map(({ source, read, error }) => ({ source: new URL(source).host, read, ...(error ? { error } : {}) })),
        margin, atomsPerCredit: ATOMS_PER_CREDIT,
        ...(callUrl ? { x402Url: callUrl + '/{id}' } : {}),
        input: '{ "resource": id, "input": upstream JSON body (POST) or query (GET) }',
        entries: [...byId.values()].map(e => ({ id: e.id, service: service(priceOf(e)), price: priceOf(e),
          method: e.method, description: e.description, ...(e.example ? { example: e.example } : {}),
          ...(e.buyers ? { buyers: e.buyers, calls: e.calls } : {}), seller: sellerTag(e.url) })),
      };
    },
    describe(n) {
      return { type: 'describe', service: service(n), details: {
        resale: 'x402', price: n, input: { resource: 'catalog id', input: 'upstream body or query' },
        maxOutputBytes: MAX_OUTPUT_BYTES, ...(catalogUrl ? { catalog: catalogUrl } : {}) } };
    },
    // null when fine, else the reason (a bad_input error: the buyer is not charged).
    problem(n, input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return 'expected { resource, input }';
      if (Object.keys(input).some(k => k !== 'resource' && k !== 'input')) return 'expected { resource, input } only';
      if (typeof input.resource !== 'string') return 'resource must be a catalog id string';
      if (input.input !== undefined && (typeof input.input !== 'object' || input.input === null || Array.isArray(input.input))) return 'input must be a JSON object';
      const entry = byId.get(input.resource);
      if (!entry) return current ? 'no such resource in the catalog' : 'the catalog is still loading, try again soon';
      const price = priceOf(entry);
      if (price !== n) return `this resource costs ${price} credits: buy ${service(price)}`;
      if (entry.method === 'GET' && Object.values(input.input ?? {}).some(v => !['string', 'number', 'boolean'].includes(typeof v))) {
        return 'GET input values must be strings, numbers or booleans';
      }
      return null;
    },
    validate(n, m) {
      const error = r.problem(n, m.input);
      return error ? { type: 'error', id: m.id, code: 'bad_input', message: error } : { type: 'valid', id: m.id };
    },
    async run(n, m, send, signal) {
      const error = r.problem(n, m.input);
      if (error) return send({ type: 'error', id: m.id, code: 'bad_input', message: error });
      const entry = byId.get(m.input.resource);
      try {
        const result = await payX402({ url: entry.url, input: m.input.input ?? {}, method: entry.method, account,
          maxAtoms: (n - margin) * ATOMS_PER_CREDIT, fetch, signal });
        if (result.method !== entry.method) entry.method = result.method; // learned on first use
        const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
        const limit = Math.min(m.limits?.maxOutputBytes ?? MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
        if (Buffer.byteLength(text) > limit) return send({ type: 'error', id: m.id, code: 'failed', message: 'upstream answer over ' + limit + ' bytes' });
        send({ type: 'event', id: m.id, event: { event: 'upstream-paid', resource: entry.id, atoms: result.paid?.atoms ?? 0 } });
        log({ event: 'upstream-paid', resource: entry.id, host: new URL(entry.url).host, atoms: result.paid?.atoms ?? 0, price: n });
        send({ type: 'piece', id: m.id, text });
        send({ type: 'done', id: m.id });
      } catch (e) {
        if (signal?.aborted) return;
        const message = e instanceof UpstreamError ? e.message : 'upstream call failed: ' + String(e.message).slice(0, 200);
        log({ event: 'upstream-failed', resource: entry.id, host: new URL(entry.url).host, error: message });
        send({ type: 'error', id: m.id, code: 'failed', message });
      }
    },
  };
  // The same goods for plain.mjs, which takes the payment itself. Prices are the ladder's, in USDC atoms.
  r.plain = {
    maxAtoms: maxCredits * ATOMS_PER_CREDIT, step: ATOMS_PER_CREDIT,
    entry: id => byId.has(id) ? { description: byId.get(id).description, atoms: priceOf(byId.get(id)) * ATOMS_PER_CREDIT } : null,
    // The price of one request, for upstreams that charge by its size: never under the entry's own. It may be over maxAtoms.
    async quote(id, input) {
      const entry = byId.get(id), listed = priceOf(entry) * ATOMS_PER_CREDIT;
      if (entry.method === 'GET' || Object.keys(input).length === 0 || JSON.stringify(input) === JSON.stringify(entry.example)) return listed;
      const atoms = await quoteX402({ url: entry.url, input: input.stream === true ? { ...input, stream: false } : input, fetch });
      return atoms === null ? listed : Math.max(listed, priceOf({ atoms }) * ATOMS_PER_CREDIT);
    },
    problem: (id, input) => r.problem(priceOf(byId.get(id)), { resource: id, input }),
    // paid: what the buyer pays. The upstream gets at most that less the margin.
    async call(id, input, { paid, ...hooks }) {
      const entry = byId.get(id);
      const result = await payX402({ url: entry.url, input, method: entry.method, account, maxAtoms: paid - margin * ATOMS_PER_CREDIT, fetch, ...hooks });
      if (result.method !== entry.method) entry.method = result.method;
      return result;
    },
  };
  if (catalog) r.setCatalog(catalog);
  return r;
}

// The spec's HTTP transport, one connector per tier under /tier/N.
export function serveHTTP(r, { port = 0, host = '127.0.0.1', publicBase, plain, usage } = {}) {
  const server = createServer((req, res) => {
    const json = (status, value, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(value === undefined ? '' : type === 'application/x-ndjson' ? value.map(m => JSON.stringify(m) + '\n').join('') : JSON.stringify(value));
    };
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && path === '/health') return json(200, { ok: true, entries: r.size, updatedAt: r.catalog?.updatedAt ?? null });
    // Any path ending in /catalog.json, so a proxy can publish it under its own prefix.
    if (req.method === 'GET' && path.endsWith('/catalog.json')) {
      usage?.count('catalog-read', who(req.headers));
      return json(200, r.publicCatalog());
    }
    if (usage && req.method === 'GET' && path.endsWith('/usage.json')) return json(200, usage.report());
    if (req.method === 'GET' && path === '/offers.json') {
      const base = publicBase ?? `http://${req.headers.host}`;
      return json(200, r.tiers.map(n => ({ url: `${base}/tier/${n}`, offer: n })));
    }
    // Any path ending in /mcp, like catalog.json. Open to browsers (CORS); stateless, so no session id and no SSE stream.
    if (path === '/mcp' || path.endsWith('/mcp')) return mcpHTTP(r, req, res, usage);
    const call = plain && /\/call\/([^/]+)$/.exec(path);
    if (call) {
      if (usage) res.on('finish', () => usage.count(callKind(req.method, req.headers, res.statusCode), who(req.headers)));
      return void plain.handle(req, res, call[1]).catch(() => { if (res.headersSent) res.destroy(); else json(500, { error: 'internal error' }); });
    }
    const match = /^\/tier\/([1-9][0-9]{0,3})\/(describe|validate|run)$/.exec(path);
    const n = match ? Number(match[1]) : NaN;
    if (!match || !r.tiers.includes(n)) return json(404, { error: 'not found' });
    const ndjson = (status, messages) => json(status, messages, 'application/x-ndjson');
    if (match[2] === 'describe') return req.method === 'GET' ? ndjson(200, [r.describe(n)]) : json(405);
    if (req.method !== 'POST') return json(405);
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { json(413); req.destroy(); } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      let m;
      try { m = JSON.parse(Buffer.concat(chunks).toString()); } catch { return json(400); }
      if (m?.type !== match[2] || typeof m.id !== 'string') return json(400);
      if (m.type === 'validate') return ndjson(200, [r.validate(n, m)]);
      usage?.count('network-job', 'node');
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableFinished) controller.abort(); });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.flushHeaders();
      void r.run(n, m, message => res.write(JSON.stringify(message) + '\n'), controller.signal).then(() => res.end());
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

const MCP_CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id' };
const MAX_MCP_BODY = 64 * 1024;
function mcpHTTP(r, req, res, usage) {
  const reply = (status, value) => {
    res.writeHead(status, { ...MCP_CORS, 'cache-control': 'no-store', ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      ...(status === 405 ? { allow: 'POST, OPTIONS' } : {}) });
    res.end(value === undefined ? '' : JSON.stringify(value));
  };
  if (req.method === 'OPTIONS') return reply(204);
  if (req.method !== 'POST') return reply(405);
  const chunks = [];
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_MCP_BODY) { reply(413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request too large' } }); req.destroy(); } else chunks.push(chunk);
  });
  req.on('end', () => {
    if (res.headersSent) return;
    let m;
    try { m = JSON.parse(Buffer.concat(chunks).toString()); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    const answer = handleMcp(r, m);
    usage?.count(mcpKind(m, answer), who(req.headers));
    return answer === undefined ? reply(202) : reply(200, answer);
  });
}

// Keeps the catalog fresh: loads the cache file first, then rebuilds every refreshHours. A failed or empty rebuild
// keeps the last good catalog.
export function keepFresh(r, { cache, refreshHours = 6, build = buildCatalog, buildOptions = {}, log = () => {} }) {
  if (cache) {
    try { r.setCatalog(JSON.parse(readFileSync(cache, 'utf8'))); log({ event: 'catalog-cached', entries: r.size }); } catch { /* none yet */ }
  }
  let timer, stopped = false;
  const refresh = async () => {
    try {
      const next = await build({ maxAtoms: r.maxAtoms, ...buildOptions });
      log({ event: 'catalog-built', entries: next.entries.length, sources: next.sources });
      if (next.entries.length > 0 && (!r.catalog || next.entries.length >= r.catalog.entries.length / 2 || next.sources.every(s => !s.error))) {
        r.setCatalog(next);
        if (cache) { writeFileSync(cache + '.tmp', JSON.stringify(next)); renameSync(cache + '.tmp', cache); }
      }
    } catch (error) {
      log({ event: 'catalog-failed', error: error.message });
    }
    if (!stopped) timer = setTimeout(refresh, refreshHours * 3600_000).unref();
  };
  const first = refresh();
  return { first, stop() { stopped = true; clearTimeout(timer); } };
}

const USAGE = `usage: silkbroad-connector-x402-resale --wallet KEYFILE [--http PORT] [--host HOST] [--margin CREDITS] [--max-credits N]
  [--deny host,host] [--source URL]... [--cache FILE] [--refresh-hours H] [--public-url URL]
  [--x402-url URL --x402-facilitator URL --x402-journal FILE [--x402-rpc URL]...]  # sell each entry at URL/ID to any x402 client
  [--usage-key BASE64_SPKI]  # daily usage totals at /usage.json, encrypted to this RSA public key`;

export function configure(argv) {
  const { values: o } = parseArgs({ args: argv, options: {
    wallet: { type: 'string' }, http: { type: 'string' }, host: { type: 'string' }, margin: { type: 'string' },
    'max-credits': { type: 'string' }, deny: { type: 'string' }, source: { type: 'string', multiple: true },
    cache: { type: 'string' }, 'refresh-hours': { type: 'string' }, 'public-url': { type: 'string' },
    'x402-url': { type: 'string' }, 'x402-facilitator': { type: 'string' }, 'x402-journal': { type: 'string' }, 'x402-rpc': { type: 'string', multiple: true },
    'usage-key': { type: 'string' } } });
  const whole = (v, d, name, min = 0) => {
    if (v === undefined) return d;
    if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`--${name} must be a whole number >= ${min}\n${USAGE}`);
    return Number(v);
  };
  if (!o.wallet) throw new Error(USAGE);
  const port = whole(o.http, 8403, 'http');
  if (port > 65535) throw new Error(USAGE);
  const plain = ['x402-url', 'x402-facilitator', 'x402-journal'].map(name => o[name]);
  if (plain.some(v => v !== undefined) !== plain.every(v => v !== undefined) || (o['x402-rpc'] && !o['x402-url'])) {
    throw new Error(`--x402-url, --x402-facilitator and --x402-journal go together\n${USAGE}`);
  }
  let usage = null;
  try { if (o['usage-key'] !== undefined) usage = createUsage(o['usage-key']); } catch (error) { throw new Error(`--usage-key: ${error.message}\n${USAGE}`); }
  return {
    usage, x402: o['x402-url'] === undefined ? null : { url: o['x402-url'].replace(/\/+$/, ''), facilitator: o['x402-facilitator'],
      journal: o['x402-journal'], rpcs: o['x402-rpc'] ?? ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'] },
    walletFile: o.wallet, port, host: o.host ?? '127.0.0.1',
    margin: whole(o.margin, 1, 'margin'), maxCredits: whole(o['max-credits'], 50, 'max-credits', 2),
    deny: (o.deny ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    sources: o.source?.length ? o.source : SOURCES, cache: o.cache,
    refreshHours: whole(o['refresh-hours'], 6, 'refresh-hours', 1), publicUrl: o['public-url']?.replace(/\/$/, ''),
  };
}

const main = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (main) {
  let config;
  try { config = configure(process.argv.slice(2)); } catch (error) { process.stderr.write(error.message + '\n'); process.exit(2); }
  const log = event => process.stderr.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  const account = privateKeyToAccount(readFileSync(config.walletFile, 'utf8').trim());
  const r = createReseller({ account, margin: config.margin, maxCredits: config.maxCredits, log, callUrl: config.x402?.url,
    catalogUrl: config.publicUrl ? config.publicUrl + '/catalog.json' : undefined });
  const fresh = keepFresh(r, { cache: config.cache, refreshHours: config.refreshHours,
    buildOptions: { sources: config.sources, deny: config.deny }, log });
  let plain, sweeper;
  if (config.x402) {
    const chain = createPublicClient({ chain: base, transport: fallback(config.x402.rpcs.map(url => http(url))) });
    const abi = parseAbi(['function authorizationState(address authorizer, bytes32 nonce) view returns (bool)']);
    plain = createPlain({ sell: r.plain, account, url: config.x402.url, log, journal: openJournal(config.x402.journal),
      facilitator: facilitatorClient(config.x402.facilitator),
      used: (authorizer, nonce) => chain.readContract({ address: BASE_USDC, abi, functionName: 'authorizationState', args: [authorizer, nonce] }) });
    let sweeping = false;
    const sweep = async () => {
      if (sweeping) return;
      sweeping = true;
      try { await plain.sweep(); } catch (error) { log({ event: 'plain-sweep-failed', error: error.message }); } finally { sweeping = false; }
    };
    void sweep();
    sweeper = setInterval(sweep, 60_000);
  }
  const server = await serveHTTP(r, { port: config.port, host: config.host, plain, usage: config.usage });
  const { address, port } = server.address();
  log({ event: 'listening', url: `http://${address.includes(':') ? `[${address}]` : address}:${port}`, payer: account.address, tiers: r.tiers.length });
  const stop = () => { fresh.stop(); clearInterval(sweeper); server.close(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
