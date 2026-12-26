// SPDX-License-Identifier: Apache-2.0
// A small x402 client for the "exact" EVM scheme on Base mainnet USDC: call, read the 402, sign an EIP-3009
// TransferWithAuthorization for the cheapest acceptable option, call again with the payment. Speaks x402 v1
// (X-PAYMENT) and v2 (PAYMENT-REQUIRED / PAYMENT-SIGNATURE). Adapted from SilkBroad/silkbroad
// integration/testnet-payment/x402-upstream.mjs.
import { randomBytes } from 'node:crypto';
import { getAddress } from 'viem';
import { BASE_USDC } from './catalog.mjs';

const V1_NAMES = { base: 'eip155:8453' };
const NETWORKS = ['eip155:8453'];
const MAX_REQUIRED = 16 * 1024;
export const MAX_RESPONSE = 1024 * 1024;
const MAX_WINDOW = 3600;
const TIMEOUT_MS = 120_000;
const STREAM_MS = 280_000;          // a streamed answer may take longer, but ends before a payment's 300 s run out
const MAX_STREAM = 8 * 1024 * 1024; // server-sent events repeat a wrapper around every token
const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};

export class UpstreamError extends Error {}
const need = (cond, message) => { if (!cond) throw new UpstreamError(message); };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64');

async function readBody(response, limit) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); need(false, 'upstream answer over ' + limit + ' bytes'); }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(text); } catch { return text; }
}

// The 402 terms of a response: in the payment-required header (v2) or the body (v1).
async function readRequired(response) {
  const header = response.headers.get('payment-required');
  if (!header) return readBody(response, MAX_REQUIRED);
  need(header.length <= MAX_REQUIRED, 'upstream PAYMENT-REQUIRED too large');
  await response.body?.cancel().catch(() => {});
  try { return JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { throw new UpstreamError('upstream PAYMENT-REQUIRED is not base64 JSON'); }
}

// What the upstream asks for exactly this POST body, in USDC atoms, unpaid. null when it names no price we could pay.
export async function quoteX402({ url, input, fetch: fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  try {
    const response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input) });
    if (response.status !== 402) { await response.body?.cancel().catch(() => {}); return null; }
    return chooseRequirement(await readRequired(response), Number.MAX_SAFE_INTEGER).atoms;
  } catch { return null; }
}

const isStream = response => /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
async function* streamBody(response) {
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    need(size <= MAX_STREAM, 'upstream stream over ' + MAX_STREAM + ' bytes');
    yield chunk;
  }
}

// The cheapest option we can pay: exact, Base mainnet, USDC, at most maxAtoms.
export function chooseRequirement(required, maxAtoms) {
  need(required && typeof required === 'object' && Array.isArray(required.accepts), 'upstream 402 has no accepts list');
  const usable = [];
  for (const a of required.accepts.slice(0, 16)) {
    if (!a || typeof a !== 'object' || a.scheme !== 'exact') continue;
    const network = V1_NAMES[a.network] ?? a.network;
    if (!NETWORKS.includes(network)) continue;
    const amount = a.amount ?? a.maxAmountRequired;
    if (typeof amount !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amount) || Number(amount) > maxAtoms) continue;
    if (typeof a.asset !== 'string' || a.asset.toLowerCase() !== BASE_USDC || typeof a.payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(a.payTo)) continue;
    if (typeof a.extra?.name !== 'string' || typeof a.extra?.version !== 'string') continue;
    usable.push({ accepted: a, chainId: 8453, atoms: Number(amount), asset: getAddress(BASE_USDC), payTo: getAddress(a.payTo.toLowerCase()),
      name: a.extra.name, version: a.extra.version, seconds: Math.min(Number(a.maxTimeoutSeconds) || 60, MAX_WINDOW) });
  }
  need(usable.length > 0, 'upstream asks for no payment we accept (exact, Base USDC, at most ' + maxAtoms + ' atoms)');
  return usable.sort((x, y) => x.atoms - y.atoms)[0];
}

// GET input goes in the query: a flat object of strings, numbers and booleans.
export function queryUrl(url, input) {
  const target = new URL(url);
  for (const [key, value] of Object.entries(input ?? {})) {
    need(['string', 'number', 'boolean'].includes(typeof value), 'GET input values must be strings, numbers or booleans (' + key + ' is not)');
    target.searchParams.set(key, String(value));
  }
  need(target.href.length <= 8192, 'GET input makes the URL over 8192 characters');
  return target.href;
}

// Signs an EIP-3009 transfer of USDC from account: the payload of an x402 "exact" payment.
export async function signTransfer(account, { chainId, asset, name, version, to, atoms, seconds, nonce = '0x' + randomBytes(32).toString('hex'),
  now = Math.floor(Date.now() / 1000) }) {
  const validAfter = now - 60, validBefore = now + seconds;
  const signature = await account.signTypedData({
    domain: { name, version, chainId, verifyingContract: asset },
    types: TYPES, primaryType: 'TransferWithAuthorization',
    message: { from: account.address, to, value: BigInt(atoms), validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), nonce },
  });
  return { signature, authorization: { from: account.address, to, value: String(atoms), validAfter: String(validAfter),
    validBefore: String(validBefore), nonce } };
}

// One paid call. method null means unknown: try POST, then GET, unpaid, and pay the one that answers 402.
// beforePay() runs once the upstream has named a price we accept and before anything is signed; when it throws, nothing
// is paid. beforeSend({ nonce, validBefore }) runs just before our signed payment leaves. maxSeconds caps its validity.
// stream: the buyer reads server-sent events. When the upstream sends them, the result has stream (an async iterable that
// throws if the upstream breaks off) in place of output. An upstream that refuses "stream": true before payment is asked
// again without it.
// Returns { output | stream, paid: { atoms, payTo } | null, method }.
export async function payX402({ url, input, method, account, maxAtoms, fetch: fetchImpl = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), signal, beforePay, beforeSend, maxSeconds = MAX_WINDOW, stream = false }) {
  need(Number.isSafeInteger(maxAtoms) && maxAtoms > 0, 'per-call cap must be a positive integer');
  const answer = async response => stream && response.ok && isStream(response) ? { stream: streamBody(response) } : { output: await readBody(response, MAX_RESPONSE) };
  const call = (how, headers) => {
    const get = how === 'GET', limit = AbortSignal.timeout(stream ? STREAM_MS : TIMEOUT_MS);
    const accept = stream ? 'text/event-stream, application/json' : 'application/json';
    return fetchImpl(get ? queryUrl(url, input) : url, {
      method: how, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
      headers: get ? { accept, ...headers } : { 'content-type': 'application/json', accept, ...headers },
      ...(get ? {} : { body: JSON.stringify(input ?? {}) }),
    });
  };
  const tries = method ? [method] : ['POST', 'GET'];
  let first, how;
  for (const t of tries) {
    how = t;
    first = await call(how, {});
    if (first.status === 402 || ![404, 405].includes(first.status) || t === tries.at(-1)) break;
    await first.body?.cancel().catch(() => {});
  }
  if (stream && [400, 422].includes(first.status) && input?.stream === true) {
    await first.body?.cancel().catch(() => {});
    input = { ...input, stream: false };
    first = await call(how, {});
  }
  if (first.status !== 402) {
    const free = await answer(first);
    need(first.ok, 'upstream answered HTTP ' + first.status);
    return { ...free, paid: null, method: how };
  }
  const required = await readRequired(first);
  const pick = chooseRequirement(required, maxAtoms);
  await beforePay?.();
  const payload = await signTransfer(account, { ...pick, to: pick.payTo, seconds: Math.min(pick.seconds, maxSeconds), now: now() });
  beforeSend?.({ nonce: payload.authorization.nonce, validBefore: Number(payload.authorization.validBefore) });
  const headers = required.x402Version === 1
    ? { 'x-payment': b64({ x402Version: 1, scheme: 'exact', network: pick.accepted.network, payload }) }
    : { 'payment-signature': b64({ x402Version: 2, ...(required.resource ? { resource: required.resource } : {}), accepted: pick.accepted,
      payload }) };
  const paid = await call(how, headers);
  const got = await answer(paid);
  need(paid.ok, 'upstream refused the paid call: HTTP ' + paid.status + (got.output?.error ? ' (' + String(got.output.error).slice(0, 200) + ')' : ''));
  return { ...got, paid: { atoms: pick.atoms, payTo: pick.payTo }, method: how };
}
