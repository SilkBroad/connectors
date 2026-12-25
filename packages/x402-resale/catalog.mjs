// SPDX-License-Identifier: Apache-2.0
// The resale catalog: every x402 endpoint the public discovery lists ("Bazaars") know about that takes USDC on Base
// mainnet under the "exact" scheme within a price cap. Nobody picks entries by hand; a deny list drops hosts.
import { createHash } from 'node:crypto';

export const SOURCES = Object.freeze([
  'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources',
  'https://facilitator.payai.network/discovery/resources',
]);
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE_NETWORKS = new Set(['base', 'eip155:8453']);
const METHODS = new Set(['GET', 'POST']);
const MAX_EXAMPLE = 512;

const text = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
// Short and stable: the same URL keeps its id across refreshes and hosts.
export const resourceId = url => createHash('sha256').update(url).digest('hex').slice(0, 16);

// Same tag = same upstream host, so readers of the public catalog can count sellers without seeing any upstream URL.
export const sellerTag = url => createHash('sha256').update(new URL(url).hostname).digest('hex').slice(0, 8);

// A host is denied when it or a parent domain is on the list.
export function denied(host, deny = []) {
  const h = host.toLowerCase();
  return deny.some(d => h === d || h.endsWith('.' + d));
}

// How often an API is used at its source, as the discovery list reports it for the last 30 days (Coinbase's `quality`).
function usageOf(item) {
  const buyers = Number(item.quality?.l30DaysUniquePayers), calls = Number(item.quality?.l30DaysTotalCalls);
  return Number.isSafeInteger(buyers) && buyers > 0 && Number.isSafeInteger(calls) && calls >= buyers ? { buyers, calls } : {};
}

// Proven demand: grows with the number of paying wallets, four times weaker when each of them paid only once
// (wallet farms and one-off fees look like that).
export const demand = ({ buyers = 0, calls = 0 }) => buyers && Math.log2(1 + buyers) * (0.25 + 0.75 * Math.min(1, calls / buyers - 1));

// Most demanded first, then cheapest. Every further API of the same host counts for less, so one busy host does not
// fill the top of the list.
export function byDemand(entries) {
  const price = (x, y) => x.atoms - y.atoms || x.url.localeCompare(y.url);
  const seen = new Map();
  return entries.map(e => ({ e, score: demand(e) }))
    .sort((x, y) => y.score - x.score || price(x.e, y.e))
    .map(({ e, score }) => {
      const { host } = new URL(e.url), nth = (seen.get(host) ?? 0) + 1;
      seen.set(host, nth);
      return { e, score: score / Math.sqrt(nth) };
    })
    .sort((x, y) => y.score - x.score || price(x.e, y.e))
    .map(({ e }) => e);
}

// Only public internet names: no IP literals, single labels or local/cluster suffixes, so a listing cannot point
// the reseller at its own network.
export function publicHost(host) {
  const h = host.toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/.test(h)
    && !/\.(local|localhost|internal|intranet|lan|home|corp|svc|cluster\.local|arpa)$/.test(h);
}

// One discovery item -> one catalog entry, or null. Reads x402 v1 (network "base", maxAmountRequired,
// outputSchema.input) and v2 (network "eip155:8453", amount, extensions.bazaar.info.input) items.
export function entryOf(item, { maxAtoms, deny = [] }) {
  if (!item || typeof item.resource !== 'string' || !item.resource.startsWith('https://')) return null;
  if (item.type !== undefined && item.type !== 'http') return null;
  let url;
  try { url = new URL(item.resource); } catch { return null; }
  if (url.username || url.password || url.port || url.href.length > 2048 || !publicHost(url.hostname) || denied(url.hostname, deny)) return null;
  const options = (Array.isArray(item.accepts) ? item.accepts : [])
    .filter(a => a && a.scheme === 'exact' && BASE_NETWORKS.has(a.network)
      && typeof a.asset === 'string' && a.asset.toLowerCase() === BASE_USDC)
    .map(a => ({ a, atoms: Number(a.amount ?? a.maxAmountRequired) }))
    .filter(({ atoms }) => Number.isSafeInteger(atoms) && atoms > 0 && atoms <= maxAtoms)
    .sort((x, y) => x.atoms - y.atoms);
  if (options.length === 0) return null;
  const { a, atoms } = options[0];
  const input = item.extensions?.bazaar?.info?.input ?? a.outputSchema?.input ?? item.metadata?.input ?? {};
  const method = typeof input.method === 'string' && METHODS.has(input.method.toUpperCase()) ? input.method.toUpperCase() : null;
  let example = input.queryParams ?? input.body;
  if (example !== undefined && (typeof example !== 'object' || example === null || Array.isArray(example)
    || JSON.stringify(example).length > MAX_EXAMPLE)) example = undefined;
  return {
    id: resourceId(url.href),
    url: url.href,
    method,
    atoms,
    description: text(a.description || item.metadata?.description || item.description, 240),
    ...(example === undefined ? {} : { example }),
    ...usageOf(item),
  };
}

// Keeps the cheapest entry per URL from each batch of items; sorted() lists them by demand
// (byDemand). Usage is kept whichever batch reported it.
export function collector(options) {
  const byUrl = new Map();
  return {
    add(items) {
      for (const item of items) {
        const e = entryOf(item, options);
        if (!e) continue;
        const known = byUrl.get(e.url);
        const usage = [e, known].find(x => x?.buyers);
        const kept = known && known.atoms <= e.atoms ? known : e;
        byUrl.set(e.url, usage ? { ...kept, buyers: usage.buyers, calls: usage.calls } : kept);
      }
    },
    sorted: () => byDemand([...byUrl.values()]),
  };
}

// All entries, one per URL, most demanded first.
export function entriesOf(items, options) {
  const c = collector(options);
  c.add(items);
  return c.sorted();
}

// Pages through one discovery list. Waits and retries on HTTP 429. Returns { items, error? }: what was read
// before a failure is kept.
// onPage(items) takes each page as it arrives, so a large list is never held whole; without it, items are returned.
export async function readSource(source, { fetch: fetchImpl = globalThis.fetch, limit = 100, maxPages = 2000, retries = 6,
  sleep = ms => new Promise(r => setTimeout(r, ms)), onPage } = {}) {
  const items = [];
  let read = 0;
  for (let page = 0, offset = 0; page < maxPages; page++) {
    const url = `${source}${source.includes('?') ? '&' : '?'}type=http&limit=${limit}&offset=${offset}`;
    let body;
    try {
      let res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      for (let i = 0; res.status === 429 && i < retries; i++) {
        await res.body?.cancel().catch(() => {});
        await sleep((Number(res.headers.get('retry-after')) || 5 * 2 ** i) * 1000);
        res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      }
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return { items, read, error: `HTTP ${res.status} at offset ${offset}` }; }
      body = await res.json();
    } catch (error) {
      return { items, read, error: `${error.message} at offset ${offset}` };
    }
    const got = Array.isArray(body?.items) ? body.items : Array.isArray(body?.resources) ? body.resources : [];
    read += got.length;
    if (onPage) onPage(got); else items.push(...got);
    const total = Number(body?.pagination?.total);
    if (got.length < limit || (Number.isFinite(total) && offset + got.length >= total)) break;
    offset += got.length;
  }
  return { items, read };
}

// Reads every source and builds the catalog. Returns { updatedAt, entries, sources: [{ source, read, error? }] }.
export async function buildCatalog({ sources = SOURCES, maxAtoms, deny = [], ...options }) {
  const c = collector({ maxAtoms, deny }), report = [];
  for (const source of sources) {
    const { read, error } = await readSource(source, { ...options, onPage: c.add });
    report.push({ source, read, ...(error ? { error } : {}) });
  }
  return { updatedAt: new Date().toISOString(), entries: c.sorted(), sources: report };
}
