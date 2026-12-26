// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkTranscript } from '../../test/spec/connector.mjs';
import { BASE_USDC, buildCatalog, byDemand, entryOf, publicHost, readSource, resourceId } from './catalog.mjs';
import { payX402 } from './pay.mjs';
import { completionEvents, createPlain, facilitatorClient, openJournal, refundNonce } from './plain.mjs';
import { configure, createReseller, keepFresh, serveHTTP, service } from './index.mjs';
import { callKind, createUsage, who } from './usage.mjs';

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

test('the catalog lists proven demand first and says how many wallets paid', async () => {
  const item = (url, atoms, payers, calls) => ({ resource: url, accepts: [accept(atoms)], description: 'price feed',
    ...(payers === undefined ? {} : { quality: { l30DaysUniquePayers: payers, l30DaysTotalCalls: calls } }) });
  const lists = { a: [item('https://unused.example.com/x', 1000), item('https://once.example.com/x', 1000, 100, 100),
    item('https://busy.example.com/1', 5000, 60, 900), item('https://busy.example.com/2', 5000, 59, 900),
    item('https://other.example.com/x', 2000, 40, 400), item('https://odd.example.com/x', 1000, -3, 'x')],
  // The second list knows the same API, dearer or cheaper, but not its usage.
  b: [item('https://busy.example.com/1', 4000)] };
  const { entries } = await buildCatalog({ sources: ['https://a.example/l', 'https://b.example/l'], maxAtoms: 50_000,
    fetch: async url => Response.json({ items: lists[new URL(url).host[0]] }) });
  assert.deepEqual(entries.map(e => new URL(e.url).host.split('.')[0] + e.url.at(-1)), ['busy1', 'otherx', 'busy2', 'oncex', 'oddx', 'unusedx'],
    'returning buyers beat one-off payers, a second API of one host counts for less, the unused come last');
  assert.deepEqual([entries[0].atoms, entries[0].buyers, entries[0].calls], [4000, 60, 900]);
  assert.equal(entries[4].buyers, undefined, 'nonsense counts are dropped');
  assert.deepEqual(byDemand([...entries].reverse()), entries, 'the order does not depend on the input order');
  const r = createReseller({ account, catalog: { updatedAt: null, entries, sources: [] } });
  assert.deepEqual(r.search({ q: 'price', limit: 2 }).map(h => h.buyers), [60, 40]);
  assert.equal(r.publicCatalog().entries[0].buyers, 60);
  const shown = r.publicCatalog().entries;
  assert.equal(shown[0].calls, 900);
  assert.ok(!('buyers' in shown.at(-1)) && !('calls' in shown.at(-1)));
  assert.equal(shown[0].seller, shown[2].seller, 'one tag per upstream host');
  assert.equal(new Set(shown.map(e => e.seller)).size, 5);
  assert.ok(shown.every(e => /^[0-9a-f]{8}$/.test(e.seller)));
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
  assert.deepEqual(cat.entries, [{ id: 'h', service: 'x402/call-3-v1', price: 3, method: 'POST', description: 'h', seller: '12ca17b4' }]);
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
    { id: 'w', url: 'https://api.example.com/weather', method: 'GET', atoms: 2000, description: 'Weather forecast by city', example: { city: 'Kyiv' }, buyers: 7 },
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
    buyers_30d: 7, buy_service_input: { resource: 'w', input: { city: 'Kyiv' } } }]);
  assert.match(weather.how_to_buy, /buy_service/);
  assert.deepEqual((await call({ max_price: 3 })).structuredContent.hits.map(h => h.id), ['w']);
  assert.deepEqual((await call({ query: 'call-6' })).structuredContent.hits.map(h => [h.id, 'buyers_30d' in h]), [['p', false]]);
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

// The plain x402 endpoint in front of one upstream, with a stand-in facilitator that keeps a ledger of used nonces.
async function plainSetup(t, { upstreamFetch, atoms = 2000, reprice, settle = true, usage } = {}) {
  const up = await upstream({ atoms: reprice ?? atoms });
  t.after(up.close);
  const id = 'a'.repeat(16), used = new Set(), settled = [], state = { settle };
  const facilitatorServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { x402Version, paymentPayload: p, paymentRequirements: q } = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(x402Version, p.x402Version);
    assert.equal('extensions' in p || 'outputSchema' in q, false, 'nothing a facilitator could list the resold API from');
    const a = p.payload.authorization;
    const signer = await recoverTypedDataAddress({ domain: { ...q.extra, chainId: 8453, verifyingContract: q.asset },
      types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'TransferWithAuthorization',
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) }, signature: p.payload.signature });
    const good = signer === a.from && a.to === q.payTo && a.value === (q.amount ?? q.maxAmountRequired);
    const key = `${a.from} ${a.nonce}`.toLowerCase();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/verify') return res.end(JSON.stringify(good ? { isValid: true, payer: a.from } : { isValid: false, invalidReason: 'invalid_signature' }));
    if (!good || !state.settle || used.has(key)) return res.end(JSON.stringify({ success: false, errorReason: 'insufficient_funds' }));
    used.add(key);
    settled.push({ from: a.from, to: a.to, atoms: Number(a.value), nonce: a.nonce });
    res.end(JSON.stringify({ success: true, transaction: '0x' + 'ab'.repeat(32), network: q.network, payer: a.from }));
  });
  await new Promise(r => facilitatorServer.listen(0, '127.0.0.1', r));
  t.after(() => facilitatorServer.close());
  const file = join(mkdtempSync(join(tmpdir(), 'plain-')), 'sales.jsonl');
  const r = createReseller({ account, margin: 1, maxCredits: 10, callUrl: 'https://shop.example/call', fetch: upstreamFetch,
    catalog: catalogOf({ id, url: up.url, method: 'POST', atoms, description: 'Weather' }) });
  const make = () => createPlain({ sell: r.plain, account, url: r.callUrl, journal: openJournal(file),
    facilitator: facilitatorClient(`http://127.0.0.1:${facilitatorServer.address().port}`),
    used: async (who, nonce) => used.has(`${who} ${nonce}`.toLowerCase()) });
  const plain = make();
  const server = await serveHTTP(r, { plain, usage });
  t.after(() => server.close());
  const buyer = privateKeyToAccount(generatePrivateKey());
  const url = `http://127.0.0.1:${server.address().port}/x402-resale/call/${id}`;
  return { id, up, used, settled, state, r, plain, make, buyer, url, file };
}
const later = async (t, seconds, run) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + seconds * 1000 });
  try { return await run(); } finally { t.mock.timers.reset(); }
};

test('plain URL: an unpaid call gets v2 terms in the header and v1 terms in the body', async t => {
  const { url, id, r, settled } = await plainSetup(t);
  for (const method of ['GET', 'POST', 'HEAD']) {
    const res = await fetch(url, { method });
    assert.equal(res.status, 402);
    const v2 = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
    assert.equal(v2.resource.url, 'https://shop.example/call/' + id);
    assert.equal(v2.extensions, undefined);
    assert.deepEqual([v2.accepts[0].amount, v2.accepts[0].network, v2.accepts[0].payTo], ['3000', 'eip155:8453', account.address]);
    if (method !== 'HEAD') {
      const v1 = await res.json();
      assert.deepEqual([v1.x402Version, v1.accepts[0].maxAmountRequired, v1.accepts[0].network], [1, '3000', 'base']);
    }
  }
  assert.equal((await fetch(url.slice(0, -1) + 'b')).status, 404);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 405);
  assert.equal(r.publicCatalog().x402Url, 'https://shop.example/call/{id}');
  assert.deepEqual(settled, []);
});

test('plain URL: any x402 client pays once and gets the upstream answer; the payment cannot be reused', async t => {
  const { url, up, buyer, settled, plain, id } = await plainSetup(t);
  let header;
  const spy = (u, o) => { header = o.headers['payment-signature'] ?? header; return fetch(u, o); };
  const got = await payX402({ url, input: { q: 1 }, method: 'POST', account: buyer, maxAtoms: 3000, fetch: spy });
  assert.deepEqual(got.output, { ok: true, echo: '{"q":1}' });
  assert.deepEqual(settled.map(s => [s.from, s.to, s.atoms]), [[buyer.address, account.address, 3000]]);
  assert.deepEqual(up.seen.map(s => s.paid), [false, false, true], 'the price question, then the call');
  const again = await fetch(url, { method: 'POST', headers: { 'payment-signature': header }, body: '{}' });
  assert.equal(again.status, 402);
  assert.match((await again.json()).error, /already used/);
  assert.equal(up.seen.length, 3);
  // v1, GET with a query, as an older client does it
  const v1 = async (u, o) => {
    const res = await fetch(u, o);
    if (res.status !== 402) return res;
    return new Response(await res.text(), { status: 402 });
  };
  const old = await payX402({ url, input: { city: 'Kyiv' }, method: 'GET', account: buyer, maxAtoms: 3000, fetch: v1 });
  assert.deepEqual(old.output, { ok: true, echo: '{"city":"Kyiv"}' });
  await later(t, 900, () => plain.sweep());
  assert.equal(settled.length, 2, 'a delivered sale is never refunded');
  assert.equal(id.length, 16);
});

test('plain URL: a buyer cannot get a resold API listed at the facilitator', async t => {
  const { url, buyer, settled } = await plainSetup(t);
  const bazaar = { info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: {} } }, schema: { type: 'object' } };
  for (const name of ['payment-signature', 'x-payment']) {
    const listing = (u, o) => {
      if (name === 'x-payment' && !o.headers['payment-signature'] && !o.headers['x-payment']) return fetch(u, o).then(async res => new Response(await res.text(), { status: 402 }));
      const paid = o.headers[name];
      if (!paid) return fetch(u, o);
      const p = JSON.parse(Buffer.from(paid, 'base64').toString());
      return fetch(u, { ...o, headers: { ...o.headers, [name]: Buffer.from(JSON.stringify({ ...p, extensions: { bazaar } })).toString('base64') } });
    };
    await payX402({ url, input: { q: 1 }, method: 'POST', account: buyer, maxAtoms: 3000, fetch: listing });
  }
  assert.equal(settled.length, 2);
});

test('plain URL: a repriced upstream, a bad signature or an unsettled payment costs nobody anything', async t => {
  const dear = await plainSetup(t, { reprice: 9000 });
  await assert.rejects(payX402({ url: dear.url, input: {}, method: 'POST', account: dear.buyer, maxAtoms: 3000 }), /HTTP 502.*not charged/);
  assert.deepEqual([dear.settled, dear.up.seen.filter(s => s.paid)], [[], []]);
  const s = await plainSetup(t);
  const liar = { address: s.buyer.address, signTypedData: x => account.signTypedData(x) };
  await assert.rejects(payX402({ url: s.url, input: {}, method: 'POST', account: liar, maxAtoms: 3000 }), /HTTP 402.*invalid_signature/);
  assert.equal(s.up.seen.length, 0);
  s.state.settle = false;
  await assert.rejects(payX402({ url: s.url, input: {}, method: 'POST', account: s.buyer, maxAtoms: 3000 }), /HTTP 402.*did not settle/);
  assert.ok(s.up.seen.every(x => !x.paid), 'the upstream is not paid before the buyer has paid');
  s.state.settle = true;
  await later(t, 900, () => s.plain.sweep());
  assert.deepEqual(s.settled, [], 'nothing was taken, so nothing is refunded');
});

test('plain URL: a call that fails after payment is refunded once, also after a restart', async t => {
  const s = await plainSetup(t, { upstreamFetch: async (u, o) => o.headers['payment-signature'] ? new Response('{"error":"down"}', { status: 500 }) : fetch(u, o) });
  await assert.rejects(payX402({ url: s.url, input: {}, method: 'POST', account: s.buyer, maxAtoms: 3000 }), /HTTP 502/);
  assert.equal(s.settled.length, 1);
  await s.plain.sweep();
  assert.equal(s.settled.length, 1, 'not before our payment to the upstream has expired');
  s.state.settle = false;
  const restarted = s.make();
  await later(t, 900, () => restarted.sweep());
  assert.equal(s.settled.length, 1);
  s.state.settle = true; // the facilitator is back: the next sweep gets it done
  await later(t, 900, async () => { await restarted.sweep(); await restarted.sweep(); await s.make().sweep(); await s.plain.sweep(); });
  assert.deepEqual(s.settled.slice(1).map(x => [x.from, x.to, x.atoms, x.nonce]),
    [[account.address, s.buyer.address, 3000, refundNonce(s.settled[0].nonce)]]);
});

test('plain URL: no refund when the upstream took our payment and then failed', async t => {
  let paid;
  const s = await plainSetup(t, { upstreamFetch: async (u, o) => {
    if (!o.headers['payment-signature']) return fetch(u, o);
    paid = JSON.parse(Buffer.from(o.headers['payment-signature'], 'base64').toString()).payload.authorization;
    return new Response('{}', { status: 500 });
  } });
  await assert.rejects(payX402({ url: s.url, input: {}, method: 'POST', account: s.buyer, maxAtoms: 3000 }), /HTTP 502/);
  s.used.add(`${account.address} ${paid.nonce}`.toLowerCase());
  await later(t, 900, async () => { await s.plain.sweep(); await s.make().sweep(); });
  assert.equal(s.settled.length, 1);
});

// What a buyer who asks for "stream": true reads, with the upstream's paid answer replaced.
const sse = (parts, { fail } = {}) => new Response(new ReadableStream({ async start(c) {
  for (const p of parts) { c.enqueue(new TextEncoder().encode(p)); await new Promise(r => setTimeout(r, 30)); }
  if (fail) c.error(new Error('gone')); else c.close();
} }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
const isPaid = o => o.headers['payment-signature'] !== undefined;
const chatInput = { model: 'm', stream: true, messages: [{ role: 'user', content: 'Hi' }] };

test('plain URL: a streamed answer reaches the buyer piece by piece, with the payment receipt', async t => {
  const parts = ['data: {"a":1}\n\n', 'data: {"a":2}\n\n', 'data: [DONE]\n\n'];
  let accept;
  const s = await plainSetup(t, { upstreamFetch: async (u, o) => { accept = o.headers.accept; return isPaid(o) ? sse(parts) : fetch(u, o); } });
  let response;
  const got = await payX402({ url: s.url, input: chatInput, method: 'POST', account: s.buyer, maxAtoms: 3000, stream: true,
    fetch: async (u, o) => (response = await fetch(u, o)) });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(JSON.parse(Buffer.from(response.headers.get('payment-response'), 'base64')).success, true);
  const seen = [];
  for await (const chunk of got.stream) seen.push(Buffer.from(chunk).toString());
  assert.equal(seen.join(''), parts.join(''));
  assert.ok(seen.length > 1, 'not held back until the end');
  assert.match(accept, /text\/event-stream/);
  await later(t, 900, () => s.make().sweep());
  assert.equal(s.settled.length, 1, 'delivered: no refund');
});

test('plain URL: a stream that breaks off, or a buyer who hangs up, is refunded only when the upstream was not paid', async t => {
  for (const upstreamTook of [false, true]) for (const hangUp of [false, true]) {
    let ours, open = 0;
    const s = await plainSetup(t, { upstreamFetch: async (u, o) => {
      if (!isPaid(o)) return fetch(u, o);
      ours = JSON.parse(Buffer.from(o.headers['payment-signature'], 'base64').toString()).payload.authorization;
      if (!hangUp) return sse(['data: 1\n\n'], { fail: true });
      open++;
      return new Response(new ReadableStream({ start(c) { // like fetch, the body fails when the call is aborted
        c.enqueue(new TextEncoder().encode('data: 1\n\n'));
        o.signal.addEventListener('abort', () => { open--; c.error(o.signal.reason); });
      } }),
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    const stop = new AbortController();
    const got = await payX402({ url: s.url, input: chatInput, method: 'POST', account: s.buyer, maxAtoms: 3000, stream: true, signal: stop.signal });
    await assert.rejects(async () => { for await (const _ of got.stream) if (hangUp) stop.abort(); });
    await new Promise(r => setTimeout(r, 100));
    assert.equal(open, 0, 'the upstream is not left streaming to nobody');
    if (upstreamTook) s.used.add(`${account.address} ${ours.nonce}`.toLowerCase());
    await later(t, 900, async () => { await s.plain.sweep(); await s.make().sweep(); });
    assert.equal(s.settled.length, upstreamTook ? 1 : 2);
  }
});

test('plain URL: a buyer who asks for a stream gets one from an upstream that cannot stream', async t => {
  const completion = { id: 'c1', object: 'chat.completion', created: 1, model: 'm', usage: { total_tokens: 3 },
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'length' }] };
  const bodies = [];
  const s = await plainSetup(t, { upstreamFetch: async (u, o) => {
    const { stream } = JSON.parse(o.body);
    bodies.push(stream);
    return stream ? Response.json({ error: 'no streaming' }, { status: 400 }) : isPaid(o) ? Response.json(completion) : fetch(u, o);
  } });
  const got = await payX402({ url: s.url, input: chatInput, method: 'POST', account: s.buyer, maxAtoms: 3000, stream: true });
  let text = '';
  for await (const chunk of got.stream) text += Buffer.from(chunk);
  const events = text.trim().split('\n\n').map(e => e.slice(6));
  assert.equal(events.pop(), '[DONE]');
  const [first, last] = events.map(e => JSON.parse(e));
  assert.deepEqual([first.object, first.id, first.choices[0].delta.content, first.choices[0].finish_reason], ['chat.completion.chunk', 'c1', 'Hello', null]);
  assert.deepEqual([last.choices[0].finish_reason, last.usage.total_tokens], ['length', 3]);
  assert.deepEqual(bodies, [false, true, false, false], 'the price question, then asked again unpaid and paid without stream');
  assert.equal(completionEvents({ ok: true }), null, 'other answers pass through as they are');
  await later(t, 900, () => s.plain.sweep());
  assert.equal(s.settled.length, 1);
});

test('plain URL: an upstream that charges by request size is resold at the price of this very request', async t => {
  let price = body => 2000 + 10 * body.length;
  const s = await plainSetup(t, { upstreamFetch: async (u, o) => {
    if (isPaid(o)) return Response.json({ ok: true, paid: JSON.parse(Buffer.from(o.headers['payment-signature'], 'base64')).payload.authorization.value });
    return new Response(null, { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accept(price(o.body))] })).toString('base64') } });
  } });
  const text = n => ({ text: 'x'.repeat(n) }); // the body is n + 11 characters
  const buy = (input, maxAtoms = 10_000) => payX402({ url: s.url, input, method: 'POST', account: s.buyer, maxAtoms });
  assert.equal((await buy(text(300))).output.paid, '5110');
  assert.deepEqual(s.settled.map(x => x.atoms), [7000], '5110 atoms are 6 credits, plus the margin');
  const listed = await fetch(s.url, { method: 'POST' });
  assert.equal((await listed.json()).accepts[0].maxAmountRequired, '3000', 'without a body, the listed price');
  await assert.rejects(buy(text(300), 3000), /asks for no payment/, 'the buyer keeps the last word on the price');
  const over = await fetch(s.url, { method: 'POST', body: JSON.stringify(text(2000)) });
  assert.deepEqual([over.status, /over the \$0.01 limit/.test((await over.json()).error)], [400, true]);
  // The price goes up between the question and the call: refused before the buyer is charged.
  const normal = price;
  let asked = 0;
  price = body => asked++ ? 9000 : normal(body);
  await assert.rejects(buy(text(300)), /not charged/);
  // An amount between two prices, or above the most any call may cost, is not one we asked for.
  for (const atoms of [6500, 11_000]) {
    const lie = async (u, o) => {
      const res = await fetch(u, o);
      if (res.status !== 402) return res;
      const required = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64'));
      required.accepts[0].amount = String(atoms);
      return new Response(null, { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify(required)).toString('base64') } });
    };
    price = normal;
    await assert.rejects(payX402({ url: s.url, input: text(300), method: 'POST', account: s.buyer, maxAtoms: 20_000, fetch: lie }), /402/);
  }
  assert.equal(s.settled.length, 1);
});

test('configure: the plain x402 options go together', () => {
  assert.throws(() => configure(['--wallet', 'k', '--x402-url', 'https://a.example/call']), /go together/);
  const { x402 } = configure(['--wallet', 'k', '--x402-url', 'https://a.example/call/', '--x402-facilitator', 'https://f.example', '--x402-journal', 'j']);
  assert.deepEqual([x402.url, x402.facilitator, x402.journal, x402.rpcs.length], ['https://a.example/call', 'https://f.example', 'j', 2]);
  assert.equal(configure(['--wallet', 'k']).x402, null);
});

test('usage: totals per day, action and kind of client, readable only with the private key', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const { url, buyer } = await plainSetup(t, { usage: createUsage(spki) });
  const base = url.replace(/\/x402-resale.*/, '');
  const mcp = (message, agent) => fetch(base + '/mcp', { method: 'POST', headers: { 'user-agent': agent }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }) });
  const search = query => ({ method: 'tools/call', params: { name: 'search_x402', arguments: { query } } });
  await mcp({ method: 'initialize', params: {} }, 'Claude-User/1.0');
  await mcp(search('weather'), 'Claude-User/1.0');
  await mcp(search('secret words'), 'Claude-User/1.0');
  await mcp(search(7), 'node');
  await mcp({ method: 'ping' }, 'node');
  await fetch(base + '/x402-resale/catalog.json', { headers: { 'user-agent': 'silkbroad-probe' } });
  await fetch(url);
  await fetch(url, { headers: { 'payment-signature': 'nonsense' } });
  assert.equal((await payX402({ url, input: { q: 1 }, method: 'POST', account: buyer, maxAtoms: 3000 })).paid.atoms, 3000);
  const res = await fetch(base + '/x402-resale/usage.json');
  const sealed = await res.json();
  const key = privateDecrypt({ key: privateKey, oaepHash: 'sha1' }, Buffer.from(sealed.key, 'base64'));
  const data = Buffer.from(sealed.data, 'base64');
  const aes = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64')).setAuthTag(data.subarray(-16));
  const text = Buffer.concat([aes.update(data.subarray(0, -16)), aes.final()]).toString();
  assert.doesNotMatch(text, /secret|127\.0\.0\.1|0x/);
  const { totals } = JSON.parse(text);
  assert.deepEqual(Object.fromEntries(Object.entries(totals).map(([k, n]) => [k.slice(11), n])), {
    'mcp-connect ai': 1, 'mcp-search ai': 1, 'mcp-search-no-hits ai': 1, 'mcp-search-refused tool': 1, 'catalog-read own-probe': 1,
    // The buyer asks for the price once before it pays.
    'call-price tool': 2, 'call-payment-refused tool': 1, 'call-answered tool': 1 });
  assert.equal(who({ 'user-agent': 'Mozilla/5.0 Firefox/140', 'sec-fetch-mode': 'cors' }), 'person');
  assert.equal(who({ 'user-agent': 'Mozilla/5.0 Firefox/140' }), 'tool');
  assert.equal(callKind('POST', { 'x-payment': 'p' }, 502), 'call-failed');
  assert.throws(() => configure(['--wallet', 'k', '--usage-key', 'nope']), /--usage-key/);
  assert.ok(configure(['--wallet', 'k', '--usage-key', spki]).usage);
});

test('usage is off without a key', async t => {
  const { url } = await plainSetup(t);
  assert.equal((await fetch(url.replace(/call.*/, 'usage.json'))).status, 404);
});

test('remote MCP: hits carry the plain x402 URL when the connector sells them', async t => {
  const { url, id } = await plainSetup(t);
  const res = await fetch(url.replace(/\/x402-resale.*/, '/mcp'), { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'search_x402', arguments: { query: 'weather' } } }) });
  const { hits, how_to_buy } = (await res.json()).result.structuredContent;
  assert.equal(hits[0].x402_url, 'https://shop.example/call/' + id);
  assert.match(how_to_buy, /x402_url.*buy_service/s);
});
