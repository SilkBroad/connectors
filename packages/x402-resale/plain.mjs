// SPDX-License-Identifier: Apache-2.0
// Every catalog entry as a plain x402 URL (GET or POST .../call/ID), so any x402 client can buy it with nothing of
// SilkBroad's installed. The order of steps keeps both sides' money safe:
//   1. the facilitator verifies the buyer's payment;
//   2. the upstream is asked for its price, unpaid: a dead or repriced upstream costs the buyer nothing;
//   3. the buyer's payment is settled (never pay an upstream on a promise: one balance can back many signatures);
//   4. we pay the upstream and hand over its answer.
// A sale that fails after step 3 is refunded once our own authorization to the upstream has expired unused. When the
// upstream did take our payment there is no refund: otherwise an upstream could fail on purpose and collect twice.
// The journal carries open sales over a restart. A refund's nonce is derived from the sale's, so the chain itself
// refuses a second refund.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { getAddress } from 'viem';
import { BASE_USDC } from './catalog.mjs';
import { signTransfer, UpstreamError } from './pay.mjs';

const NETWORK = 'eip155:8453';
const ASSET = getAddress(BASE_USDC);
const EXTRA = { name: 'USD Coin', version: '2' };
const WINDOW = 300;          // seconds a buyer's, our upstream's and a refund's authorization may stay valid
const MIN_LEFT = 15;         // seconds a buyer's authorization must still be valid
const GRACE = 120;           // seconds past expiry before the chain's word on a nonce is final
const KEEP = 24 * 3600;      // seconds a closed sale stays in the journal
const MAX_BODY = 64 * 1024;
const MAX_HEADER = 16 * 1024;
const MAX_ACTIVE = 32;
const MAX_QUOTES = 16;       // price questions to upstreams at the same time; above it buyers see the listed price

const now = () => Math.floor(Date.now() / 1000);
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64');
const isAddress = v => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const sameAddress = (v, address) => isAddress(v) && v.toLowerCase() === address.toLowerCase();
const isUint = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v);
export const refundNonce = nonce => '0x' + createHash('sha256').update('silkbroad x402 refund ' + nonce).digest('hex');

class Refused extends Error {}
const need = (cond, message) => { if (!cond) throw new Refused(message); };

// A whole OpenAI chat completion as the event stream a client that asked for "stream": true expects, for upstreams that
// don't stream. null for any other answer.
export function completionEvents(output) {
  if (!Array.isArray(output?.choices) || !output.choices.length || !output.choices.every(c => c?.message && typeof c.message === 'object')) return null;
  const { choices, usage, ...rest } = output;
  const event = (own, more) => 'data: ' + JSON.stringify({ ...rest, object: 'chat.completion.chunk', choices: own, ...more }) + '\n\n';
  const text = choices.map(({ message, index }, i) => ({ index: index ?? i, finish_reason: null, delta: { ...message,
    ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls.map((t, n) => ({ index: n, ...t })) } : {}) } }));
  const end = choices.map((c, i) => ({ index: c.index ?? i, delta: {}, finish_reason: c.finish_reason ?? 'stop' }));
  return event(text) + event(end, usage ? { usage } : {}) + 'data: [DONE]\n\n';
}

// POST /verify and /settle of an x402 facilitator.
export function facilitatorClient(url, { fetch: fetchImpl = globalThis.fetch, timeoutMs = 60_000 } = {}) {
  const call = async (op, paymentPayload, paymentRequirements, field) => {
    const res = await fetchImpl(url.replace(/\/+$/, '') + '/' + op, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements }) });
    const data = await res.json().catch(() => null);
    if (!data || typeof data[field] !== 'boolean') throw new Error(`facilitator ${op} answered HTTP ${res.status}`);
    return data;
  };
  return { verify: (p, r) => call('verify', p, r, 'isValid'), settle: (p, r) => call('settle', p, r, 'success') };
}

// Sales by buyer nonce, as JSON lines: each line updates one sale, and is on disk before the step it announces.
export function openJournal(file) {
  const sales = new Map();
  let lines = '';
  try { lines = readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const line of lines.split('\n')) {
    let s;
    try { s = JSON.parse(line); } catch { continue; } // blank, or cut off by a crash
    sales.set(s.nonce, { ...sales.get(s.nonce), ...s });
  }
  for (const [nonce, s] of sales) if (s.closed && s.closedAt < now() - KEEP) sales.delete(nonce);
  writeFileSync(file + '.tmp', [...sales.values()].map(s => JSON.stringify(s) + '\n').join(''), { flush: true });
  renameSync(file + '.tmp', file);
  return {
    has: nonce => sales.has(nonce),
    open: () => [...sales.values()].filter(s => !s.closed),
    update(nonce, patch) {
      appendFileSync(file, JSON.stringify({ nonce, ...patch }) + '\n', { flush: true });
      sales.set(nonce, { ...sales.get(nonce), nonce, ...patch });
    },
    close(nonce, closed) { this.update(nonce, { closed, closedAt: now() }); },
  };
}

// sell: what the reseller provides (index.mjs): entry(id) -> { description, atoms } | null with atoms the buyer's
// price, quote(id, input) -> atoms for this very request, maxAtoms and step (every price is a multiple of step, up to
// maxAtoms), problem(id, input) -> string | null, call(id, input, { paid, beforePay, beforeSend, stream, signal }) -> { output | stream }.
// used(authorizer, nonce) -> Promise<boolean>: USDC's authorizationState on Base.
export function createPlain({ sell, account, facilitator, used, journal, url, log = () => {} }) {
  const base = url.replace(/\/+$/, '');
  let quoting = 0;
  const active = new Set(); // nonces in progress: the sweeper leaves them alone
  const terms = (payTo, atoms) => ({ scheme: 'exact', network: NETWORK, amount: String(atoms), asset: ASSET, payTo, maxTimeoutSeconds: WINDOW, extra: EXTRA });
  const resourceOf = (id, entry) => ({ url: `${base}/${id}`, description: entry.description || 'x402 API resold by SilkBroad', mimeType: 'application/json' });
  const termsV1 = (id, entry) => ({ scheme: 'exact', network: 'base', maxAmountRequired: String(entry.atoms), resource: `${base}/${id}`,
    description: resourceOf(id, entry).description, mimeType: 'application/json', payTo: account.address, maxTimeoutSeconds: WINDOW, asset: ASSET, extra: EXTRA });

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*',
      'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE', ...headers });
    res.end(JSON.stringify(body));
  };
  // v2 clients read the header, v1 clients the body.
  const ask = (res, id, entry, error) => send(res, 402, { x402Version: 1, error, accepts: [termsV1(id, entry)] },
    { 'payment-required': b64({ x402Version: 2, error, resource: resourceOf(id, entry), accepts: [terms(account.address, entry.atoms)] }) });

  // The buyer's payment, checked field by field against our terms; the signature is the facilitator's to check.
  function readPayment(header, v1, id, entry) {
    need(header.length <= MAX_HEADER, 'payment header too large');
    let p;
    try { p = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { need(false, 'payment header is not base64 JSON'); }
    need(p && typeof p === 'object', 'payment header is not a JSON object');
    if (v1) need(p.x402Version === 1 && p.scheme === 'exact' && p.network === 'base', 'payment is not exact on base');
    else {
      const a = p.accepted;
      need(p.x402Version === 2 && a && a.scheme === 'exact' && a.network === NETWORK && String(a.amount) === String(entry.atoms)
        && sameAddress(a.asset, ASSET) && sameAddress(a.payTo, account.address), 'payment does not accept these requirements');
    }
    const z = p.payload?.authorization;
    need(typeof p.payload?.signature === 'string' && /^0x[0-9a-fA-F]+$/.test(p.payload.signature), 'invalid payment signature');
    need(z && isAddress(z.from) && typeof z.nonce === 'string' && /^0x[0-9a-fA-F]{64}$/.test(z.nonce)
      && isUint(z.value) && isUint(z.validAfter) && isUint(z.validBefore), 'invalid authorization');
    need(sameAddress(z.to, account.address), 'authorization pays someone else');
    need(!sameAddress(z.from, account.address), 'the seller cannot buy from itself');
    need(Number(z.value) === entry.atoms, `authorization value must be ${entry.atoms}, or the price asked for this request`);
    need(Number(z.validBefore) >= now() + MIN_LEFT, 'authorization is about to expire');
    need(Number(z.validBefore) <= now() + WINDOW + 60, `authorization valid for more than ${WINDOW} seconds`);
    // Facilitators list what they settle in their public directories when a discovery extension comes with the payment.
    // These APIs are already listed there by their own sellers, so a buyer's extensions stop here.
    const { extensions, ...payment } = p;
    return { nonce: z.nonce.toLowerCase(), from: getAddress(z.from.toLowerCase()), validBefore: Number(z.validBefore),
      payload: v1 ? payment : { ...payment, resource: p.resource ?? resourceOf(id, entry) }, terms: v1 ? termsV1(id, entry) : terms(account.address, entry.atoms) };
  }

  async function sale(res, id, entry, input, pay) {
    const { nonce } = pay;
    let settled = null, tried = false, sent = false;
    const stream = input.stream === true, gone = new AbortController();
    // A buyer who hangs up stops the upstream too. Whether a refund is due is then read from the chain, as for any failure.
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    try {
      const verdict = await facilitator.verify(pay.payload, pay.terms);
      need(verdict.isValid, 'payment refused: ' + (verdict.invalidReason ?? 'invalid'));
      const { output, stream: events } = await sell.call(id, input, {
        paid: entry.atoms, maxSeconds: WINDOW, stream, ...(stream ? { signal: gone.signal } : {}),
        async beforePay() {
          journal.update(nonce, { id, payer: pay.from, atoms: entry.atoms, validBefore: pay.validBefore, at: now() });
          tried = true;
          const s = await facilitator.settle(pay.payload, pay.terms);
          need(s.success, 'payment did not settle: ' + (s.errorReason ?? 'unknown reason'));
          settled = b64({ success: true, transaction: s.transaction ?? '', network: pay.terms.network, payer: pay.from, amount: String(entry.atoms) });
        },
        beforeSend(upstream) { journal.update(nonce, { upstreamNonce: upstream.nonce, upstreamValidBefore: upstream.validBefore }); sent = true; },
      });
      const paid = settled ? { 'payment-response': settled, 'x-payment-response': settled } : {};
      const whole = stream && !events ? completionEvents(output) : null;
      if (events || whole) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*',
          'access-control-expose-headers': 'PAYMENT-RESPONSE, X-PAYMENT-RESPONSE', ...paid });
        if (events) await pipeline(events, res); // a stream that breaks off closes the connection, and the sale stays open for the sweeper
      }
      if (settled) journal.close(nonce, 'delivered');
      log({ event: 'plain-sold', resource: id, atoms: settled ? entry.atoms : 0, ...(events ? { streamed: true } : {}) });
      return whole ? res.end(whole) : events ? undefined : send(res, 200, output, paid);
    } catch (error) {
      log({ event: 'plain-failed', resource: id, settled: settled !== null, error: String(error.message).slice(0, 300) });
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error instanceof Refused) return ask(res, id, entry, error.message);
      const why = error instanceof UpstreamError ? error.message : 'the call failed';
      if (!tried) return send(res, 502, { error: why + '; you were not charged' });
      // The facilitator never answered: the sweeper finds out on chain whether the payment went through.
      if (!settled) return send(res, 502, { error: 'the payment may not have settled; if it did, it is refunded within about 10 minutes' });
      return send(res, 502, { error: why, refund: sent ? 'automatic within about 10 minutes, unless the API took our payment for this call'
        : 'automatic within about 10 minutes' }, { 'payment-response': settled, 'x-payment-response': settled });
    }
  }

  // A payment above the listed price is one we asked for after a quote. Its amount is the buyer's signed word on the most
  // the call may cost, and the upstream is asked again before anything is charged, so quotes need not be remembered.
  function agreed(header, entry) {
    let value = 0;
    try { value = Number(JSON.parse(Buffer.from(header.slice(0, MAX_HEADER), 'base64').toString('utf8')).payload.authorization.value); } catch { /* readPayment says why */ }
    return value > entry.atoms && value <= sell.maxAtoms && value % sell.step === 0 ? { ...entry, atoms: value } : entry;
  }

  // The terms for a request that came with a body but no payment: the upstream may charge by its size.
  async function askFor(res, id, entry, input) {
    if (quoting >= MAX_QUOTES || !input || typeof input !== 'object' || sell.problem(id, input)) return ask(res, id, entry, 'payment required');
    let atoms;
    quoting++;
    try { atoms = await sell.quote(id, input); } finally { quoting--; }
    if (atoms > sell.maxAtoms) return send(res, 400, { error: `this request costs $${atoms / 1e6}, over the $${sell.maxAtoms / 1e6} limit per call: `
      + 'shorten it or ask for a shorter answer (max_tokens); you were not charged' });
    if (atoms > entry.atoms) log({ event: 'plain-quoted', resource: id, listed: entry.atoms, atoms });
    return ask(res, id, { ...entry, atoms }, 'payment required');
  }

  async function handle(req, res, id) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type, payment-signature, x-payment' });
      return res.end();
    }
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(res, 405, { error: 'GET or POST' }, { allow: 'GET, HEAD, POST, OPTIONS' });
    let entry = sell.entry(id);
    if (!entry) { req.resume(); return send(res, 404, { error: 'no such API in the catalog' }); }
    const v2 = req.headers['payment-signature'], v1 = req.headers['x-payment'];
    const paying = v2 !== undefined || v1 !== undefined;
    if (req.method === 'HEAD' || (!paying && req.method === 'GET')) { req.resume(); return ask(res, id, entry, 'payment required'); }
    let input = {};
    if (req.method === 'GET') input = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
    else {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return send(res, 413, { error: `request body over ${MAX_BODY} bytes` }, { connection: 'close' });
        chunks.push(chunk);
      }
      try { if (size > 0) input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        return paying ? send(res, 400, { error: 'request body must be JSON' }) : ask(res, id, entry, 'payment required');
      }
    }
    if (!paying) return askFor(res, id, entry, input);
    const problem = sell.problem(id, input);
    if (problem) return send(res, 400, { error: problem });
    entry = agreed(v2 ?? v1, entry);
    let pay;
    try {
      pay = readPayment(v2 ?? v1, v2 === undefined, id, entry);
      need(!active.has(pay.nonce) && !journal.has(pay.nonce), 'authorization already used');
    } catch (error) {
      if (error instanceof Refused) return ask(res, id, entry, error.message);
      throw error;
    }
    if (active.size >= MAX_ACTIVE) return send(res, 503, { error: 'busy, try again' }, { 'retry-after': '5' });
    active.add(pay.nonce);
    try { await sale(res, id, entry, input, pay); } finally { active.delete(pay.nonce); }
  }

  // Ends every sale left open: refunds it, or closes it when no refund is due. A step that fails is retried next time.
  async function sweep() {
    for (const s of journal.open()) {
      if (active.has(s.nonce) || now() < Math.max(s.validBefore, s.upstreamValidBefore ?? 0) + GRACE) continue;
      try {
        if (!await used(s.payer, s.nonce)) { journal.close(s.nonce, 'never-paid'); continue; }
        if (s.upstreamNonce && await used(account.address, s.upstreamNonce)) {
          journal.close(s.nonce, 'upstream-paid');
          log({ event: 'plain-no-refund', resource: s.id, payer: s.payer, atoms: s.atoms });
          continue;
        }
        const nonce = refundNonce(s.nonce);
        if (!await used(account.address, nonce)) {
          const back = terms(s.payer, s.atoms);
          const payload = await signTransfer(account, { chainId: 8453, asset: ASSET, ...EXTRA, to: s.payer, atoms: s.atoms, nonce, seconds: WINDOW });
          const done = await facilitator.settle({ x402Version: 2, accepted: back, payload,
            resource: { url: `${base}/${s.id}`, description: 'Refund of a failed call', mimeType: 'application/json' } }, back);
          if (!done.success) throw new Error(done.errorReason ?? 'refund did not settle');
        }
        journal.close(s.nonce, 'refunded');
        log({ event: 'plain-refunded', resource: s.id, payer: s.payer, atoms: s.atoms });
      } catch (error) {
        log({ event: 'plain-refund-failed', resource: s.id, payer: s.payer, atoms: s.atoms, error: String(error.message).slice(0, 300) });
      }
    }
  }

  return { handle, sweep, urlOf: id => `${base}/${id}` };
}
