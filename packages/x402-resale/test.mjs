// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkTranscript } from '../../test/spec/connector.mjs';
import { BASE_USDC, buildCatalog, entryOf, publicHost, readSource, resourceId } from './catalog.mjs';
import { configure, createReseller, keepFresh, serveHTTP, service } from './index.mjs';

const account = privateKeyToAccount(generatePrivateKey());
const PAY_TO = '0x' + '11'.repeat(20);
const accept = (atoms, extra = {}) => ({ scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: String(atoms), payTo: PAY_TO,
  maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' }, ...extra });

test('entryOf reads v1 and v2 discovery items and drops what we cannot or must not pay', () => {
  const v2 = { resource: 'https://api.example.com/weather', type: 'http', accepts: [accept(3000), accept(2000)],
    extensions: { bazaar: { info: { input: { type: 'http', method: 'get', queryParams: { city: 'Kyiv' } } } } }, description: ' Weather  now ' };
  const e = entryOf(v2, { maxAtoms: 50_000 });
  assert.deepEqual(e, { id: resourceId('https://api.example.com/weather'), url: 'https://api.example.com/weather', method: 'GET',
    atoms: 2000, description: 'Weather now', example: { city: 'Kyiv' } });
  const v1 = { resource: 'https://x.example.org/a', accepts: [{ scheme: 'exact', network: 'base', asset: BASE_USDC.toUpperCase().replace('0X', '0x'),
    maxAmountRequired: '1000', payTo: PAY_TO, description: 'v1 thing', outputSchema: { input: { method: 'POST', body: { q: 1 } } } }] };
  assert.equal(entryOf(v1, { maxAtoms: 50_000 }).method, 'POST');
  assert.equal(entryOf({ ...v1, accepts: [{ ...v1.accepts[0], outputSchema: undefined }] }, { maxAtoms: 50_000 }).method, null);
  const drop = item => assert.equal(entryOf(item, { maxAtoms: 50_000, deny: ['bad.example'] }), null);
  drop({ ...v2, accepts: [accept(60_000)] });                                   // over the cap
  drop({ ...v2, accepts: [accept(1000, { network: 'eip155:84532' })] });        // testnet
  drop({ ...v2, accepts: [accept(1000, { asset: '0x' + '22'.repeat(20) })] });  // not USDC
  drop({ ...v2, accepts: [accept(1000, { scheme: 'upto' })] });
  drop({ ...v2, resource: 'http://api.example.com/x' });
  drop({ ...v2, resource: 'https://10.0.0.1/x' });
  drop({ ...v2, resource: 'https://kubernetes.default.svc/x' });
  drop({ ...v2, resource: 'https://api.example.com:8443/x' });
  drop({ ...v2, resource: 'https://deep.bad.example/x' });
  drop({ ...v2, type: 'mcp' });
  assert.ok(publicHost('a.b.co') && !publicHost('localhost') && !publicHost('host.cluster.local') && !publicHost('1.2.3.4'));
});

test('readSource pages, waits out 429 and keeps what it read before a failure', async () => {
  const calls = [];
  let limited = false;
  const fetch = async url => {
    calls.push(url);
    const offset = Number(new URL(url).searchParams.get('offset'));
    if (offset === 2 && !limited) { limited = true; return new Response('', { status: 429, headers: { 'retry-after': '0' } }); }
    if (offset === 4) return new Response('', { status: 500 });
    return Response.json({ items: [{ n: offset }, { n: offset + 1 }], pagination: { total: 6 } });
  };
  const got = await readSource('https://d.example/list', { fetch, limit: 2, sleep: async () => {} });
  assert.deepEqual(got.items.map(i => i.n), [0, 1, 2, 3]);
  assert.match(got.error, /HTTP 500 at offset 4/);
  assert.equal(calls.length, 4);
  const full = await buildCatalog({ sources: ['https://a.example/l', 'https://b.example/l'], maxAtoms: 50_000, limit: 100,
    fetch: async url => Response.json({ items: url.startsWith('https://a') ? [
      { resource: 'https://one.example.com/x', accepts: [accept(5000)] }, { resource: 'https://two.example.com/y', accepts: [accept(1000)] }]
      : [{ resource: 'https://one.example.com/x', accepts: [accept(4000)] }] }) });
  assert.deepEqual(full.entries.map(e => [e.url, e.atoms]), [['https://two.example.com/y', 1000], ['https://one.example.com/x', 4000]]);
  assert.deepEqual(full.sources.map(s => s.read), [2, 1]);
});

// A local x402 seller: answers 402 to an unpaid call on its method, checks the signed authorization on a paid one.
async function upstream({ atoms = 2000, method = 'POST', version = 2 } = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    if (req.method !== method) { res.writeHead(405); return res.end(); }
    const header = req.headers['payment-signature'] ?? req.headers['x-payment'];
    const required = { x402Version: version, accepts: [accept(atoms, version === 1 ? { network: 'base', maxAmountRequired: String(atoms), amount: undefined } : {})] };
    if (!header) {
      seen.push({ paid: false });
      if (version === 1) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify(required)); }
      res.writeHead(402, { 'payment-required': Buffer.from(JSON.stringify(required)).toString('base64') });
      return res.end();
    }
    const p = JSON.parse(Buffer.from(header, 'base64').toString());
    const a = p.payload.authorization;
    const signer = await recoverTypedDataAddress({ domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) }, signature: p.payload.signature });
    seen.push({ paid: true, signer, value: a.value, to: a.to, query: new URL(req.url, 'http://x').search, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, echo: body || new URL(req.url, 'http://x').search }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/api`, seen, close: () => server.close() };
}

const catalogOf = (...entries) => ({ updatedAt: '2026-12-20T00:00:00Z', entries, sources: [] });

test('a tier sells exactly the catalog entries at its price, pays upstream and returns the answer', async t => {
  const up = await upstream({ atoms: 2000 });
  t.after(up.close);
  const entry = { id: 'aaaa', url: up.url, method: 'POST', atoms: 2000, description: 'thing' };
  const r = createReseller({ account, margin: 1, maxCredits: 5, catalog: catalogOf(entry, { id: 'big', url: up.url + '2', method: 'GET', atoms: 9000, description: 'too dear' }) });
  assert.deepEqual(r.tiers, [2, 3, 4, 5]);
  assert.equal(r.size, 1); // 9000 atoms = 9 + 1 credits, over the ladder
  assert.equal(r.priceOf(entry), 3);
  assert.match(r.problem(2, { resource: 'aaaa', input: {} }), /costs 3 credits: buy x402\/call-3-v1/);
  assert.match(r.problem(3, { resource: 'nope' }), /no such resource/);
  assert.match(r.problem(3, { resource: 'aaaa', extra: 1 }), /only/);
  assert.equal(r.problem(3, { resource: 'aaaa', input: { q: 'x' } }), null);
  const out = [];
  await r.run(3, { type: 'run', id: 'j1', input: { resource: 'aaaa', input: { q: 'x' } }, meter: null, limits: { maxOutputBytes: 4096 } }, m => out.push(m));
  assert.deepEqual(out.map(m => m.type), ['event', 'piece', 'done']);
  assert.deepEqual(JSON.parse(out[1].text), { ok: true, echo: '{"q":"x"}' });
  assert.deepEqual(up.seen.map(s => s.paid), [false, true]);
  assert.equal(up.seen[1].signer, account.address);
  assert.equal(up.seen[1].value, '2000');
  assert.equal(r.publicCatalog().entries[0].service, service(3));
  assert.equal(r.publicCatalog().entries[0].url, undefined);
});

test('an unknown method is probed unpaid, GET input goes in the query, v1 sellers work too', async t => {
  const up = await upstream({ atoms: 1000, method: 'GET', version: 1 });
  t.after(up.close);
  const entry = { id: 'g', url: up.url, method: null, atoms: 1000, description: '' };
  const r = createReseller({ account, margin: 0, maxCredits: 3, catalog: catalogOf(entry) });
  const out = [];
  await r.run(1, { type: 'run', id: 'j', input: { resource: 'g', input: { city: 'Kyiv', n: 2 } }, meter: null, limits: { maxOutputBytes: 4096 } }, m => out.push(m));
  assert.equal(out.at(-1).type, 'done', JSON.stringify(out));
  assert.equal(up.seen.at(-1).query, '?city=Kyiv&n=2');
  assert.equal(entry.method, 'GET');
});

test('an upstream that raised its price is not paid, and the job fails (the node refunds the buyer)', async t => {
  const up = await upstream({ atoms: 7000 });
  t.after(up.close);
  const r = createReseller({ account, margin: 1, maxCredits: 10, catalog: catalogOf({ id: 'u', url: up.url, method: 'POST', atoms: 2000, description: '' }) });
  const out = [];
  await r.run(3, { type: 'run', id: 'j', input: { resource: 'u' }, meter: null, limits: { maxOutputBytes: 4096 } }, m => out.push(m));
  assert.deepEqual(out, [{ type: 'error', id: 'j', code: 'failed', message: 'upstream asks for no payment we accept (exact, Base USDC, at most 2000 atoms)' }]);
  assert.ok(up.seen.every(s => !s.paid));
});

test('HTTP transport: one spec connector per tier, offers.json and catalog.json', async t => {
  const up = await upstream({ atoms: 1500 });
  t.after(up.close);
  const r = createReseller({ account, margin: 1, maxCredits: 4, catalog: catalogOf({ id: 'h', url: up.url, method: 'POST', atoms: 1500, description: 'h' }),
    catalogUrl: 'https://node.example/x402-catalog.json' });
  const server = await serveHTTP(r);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const offers = await (await fetch(base + '/offers.json')).json();
  assert.deepEqual(offers, [2, 3, 4].map(n => ({ url: `${base}/tier/${n}`, offer: n })));
  assert.equal((await fetch(base + '/tier/1/describe')).status, 404);
  const lines = [];
  const talk = async (path, message) => {
    if (message) lines.push('> ' + JSON.stringify(message));
    const res = await fetch(base + '/tier/3/' + path, message ? { method: 'POST', body: JSON.stringify(message) } : {});
    for (const l of (await res.text()).trim().split('\n')) lines.push('< ' + l);
  };
  lines.push('> {"type":"describe"}');
  await talk('describe');
  await talk('validate', { type: 'validate', id: 'v1', input: { resource: 'h', input: { a: 1 } } });
  await talk('validate', { type: 'validate', id: 'v2', input: { resource: 'h', input: [] } });
  await talk('run', { type: 'run', id: 'r1', input: { resource: 'h', input: { a: 1 } }, meter: null, limits: { maxOutputBytes: 4096 } });
  checkTranscript(lines.join('\n'));
  const described = JSON.parse(lines[1].slice(2));
  assert.equal(described.service, 'x402/call-3-v1');
  assert.equal(described.details.catalog, 'https://node.example/x402-catalog.json');
  assert.ok(Buffer.byteLength(JSON.stringify(described.details)) <= 1024);
  assert.match(lines.at(-1), /"done"/);
  const cat = await (await fetch(base + '/x402-resale/catalog.json')).json();
  assert.equal(cat.count, 1);
  assert.deepEqual(cat.sources, []);
  assert.deepEqual(cat.entries, [{ id: 'h', service: 'x402/call-3-v1', price: 3, method: 'POST', description: 'h' }]);
  assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true, entries: 1, updatedAt: '2026-12-20T00:00:00Z' });
});

test('keepFresh loads the cache, rebuilds, and keeps the last good catalog when a rebuild collapses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resale-'));
  const cache = join(dir, 'catalog.json');
  const e = (id, atoms = 1000) => ({ id, url: 'https://' + id + '.example.com/', method: 'GET', atoms, description: '' });
  writeFileSync(cache, JSON.stringify(catalogOf(e('a'), e('b'), e('c'), e('d'))));
  const r = createReseller({ account, maxCredits: 5 });
  let next = { updatedAt: 'x', entries: [e('a')], sources: [{ source: 's', read: 1, error: 'HTTP 500 at offset 100' }] };
  const fresh = keepFresh(r, { cache, build: async () => next });
  assert.equal(r.size, 4);
  await fresh.first;
  assert.equal(r.size, 4); // one entry from a failed source does not replace four
  fresh.stop();
  next = { updatedAt: 'y', entries: [e('a'), e('b'), e('z')], sources: [{ source: 's', read: 3 }] };
  const again = keepFresh(r, { build: async () => next });
  await again.first;
  again.stop();
  assert.equal(r.catalog.updatedAt, 'y');
});

test('configure', () => {
  assert.throws(() => configure([]), /usage/);
  const c = configure(['--wallet', 'k', '--deny', 'A.com, b.org', '--margin', '0', '--public-url', 'https://n.example/']);
  assert.deepEqual([c.port, c.margin, c.maxCredits, c.deny, c.publicUrl], [8403, 0, 50, ['a.com', 'b.org'], 'https://n.example']);
});

test('remote MCP: initialize, tools/list and search_x402 over HTTP, notifications 202, no GET stream', async t => {
  const r = createReseller({ account, margin: 1, maxCredits: 10, catalog: catalogOf(
    { id: 'w', url: 'https://api.example.com/weather', method: 'GET', atoms: 2000, description: 'Weather forecast by city', example: { city: 'Kyiv' } },
    { id: 'p', url: 'https://api.example.com/price', method: 'POST', atoms: 5000, description: 'Token price' }) });
  const server = await serveHTTP(r);
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const rpc = async body => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
  };
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal((await rpc({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).body.result.protocolVersion, '2025-06-18');
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.body.result.tools.map(x => x.name), ['search_x402']);
  const call = async args => (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_x402', arguments: args } })).body.result;
  const found = await call({ query: 'WEATHER kyiv' });
  assert.equal(found.structuredContent.hits.length, 0, 'example values are not searched');
  const weather = (await call({ query: 'weather forecast' })).structuredContent;
  assert.equal(weather.count, 2);
  assert.deepEqual(weather.hits, [{ id: 'w', service: 'x402/call-3-v1', price: 3, usd: 0.003, method: 'GET', description: 'Weather forecast by city',
    buy_service_input: { resource: 'w', input: { city: 'Kyiv' } } }]);
  assert.match(weather.how_to_buy, /buy_service/);
  assert.deepEqual((await call({ max_price: 3 })).structuredContent.hits.map(h => h.id), ['w']);
  assert.deepEqual((await call({ query: 'call-6' })).structuredContent.hits.map(h => h.id), ['p']);
  assert.equal((await call({ limit: 1 })).structuredContent.hits.length, 1);
  assert.equal((await call({ limit: 99 })).isError, true);
  assert.equal((await call({ nope: 1 })).isError, true);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'buy', arguments: {} } })).body.error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).body.error.code, -32601);
  assert.equal((await rpc([{ jsonrpc: '2.0', id: 6, method: 'ping' }])).body.error.code, -32600);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'OPTIONS' })).status, 204);
  assert.equal((await fetch(url, { method: 'POST', body: '{' })).status, 400);
  assert.equal((await fetch(url.replace('/mcp', '/x402-resale/mcp'), { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) })).status, 200);
});
