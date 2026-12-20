#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Sells one-prompt chat completions (inference/prompt-v1) from any OpenAI-compatible chat API: OpenAI, OpenRouter,
// Anthropic's OpenAI-compatible endpoint, a local vLLM. A child-process connector (SilkBroad/spec spec/connectors.md):
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
//     --connector-cmd "npx silkbroad-connector-openai-upstream --url https://api.openai.com/v1 --model gpt-4o-mini --key-file upstream.key"
// The API key is read from a file and only ever sent in the Authorization header to --url. Errors never echo upstream
// bodies, which may quote the request or the key.
import { readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const SERVICE = 'inference/prompt-v1';
const DEFAULT_PROMPT = 512, DEFAULT_OUTPUT = 4096, BYTES_PER_TOKEN = 32;
const MAX_PROMPT_CEILING = 1_000_000 - 16, MAX_OUTPUT_CEILING = 256 * 256;
const TEMPLATE_TOKENS = 32, MAX_OFFER = 1_000_000;
const MAX_PIECE = 256, TIMEOUT_MS = 20_000, LINE_LIMIT = 64 * 1024, TOTAL_LIMIT = 256 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

const fail = message => { throw new Error(message); };
const need = (ok, message) => ok || fail(message);
const bytes = text => Buffer.byteLength(text);

// Base URL of an OpenAI-compatible API, e.g. https://openrouter.ai/api/v1. Plain HTTP only on loopback.
export function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { fail('invalid upstream URL'); }
  need(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)), 'upstream URL must be HTTPS (HTTP only on loopback)');
  need(!url.username && !url.password && !url.search && !url.hash, 'upstream URL must not carry credentials, query or fragment');
  return new URL(url.pathname.replace(/\/+$/, '') + '/chat/completions', url.origin);
}

function limit(value, fallback, max, name) {
  if (value === undefined) return fallback;
  need(/^[1-9][0-9]{0,6}$/.test(value) && Number(value) <= max, `${name} must be 1-${max}`);
  return Number(value);
}

// Upstream rates are atoms (test-token base units, 1e-6 dollar) per million tokens, e.g. "$0.10 in / $0.40 out per
// 1M tokens" is 100000,400000.
export function parseRates(value) {
  const match = typeof value === 'string' && /^(0|[1-9][0-9]{0,9}),(0|[1-9][0-9]{0,9})$/.exec(value);
  need(match, '--cost must be IN,OUT atoms per million tokens');
  return { input: Number(match[1]), output: Number(match[2]) };
}

export function parseMargin(value) {
  need(typeof value === 'string' && /^(0|[1-9][0-9]{0,3})(\.[0-9]{1,2})?$/.test(value), '--margin must be a percentage like 20 or 2.5');
  return Number(value);
}

// Upstream cost of a job in atoms, rounded up.
export const usageCost = (rates, { promptTokens, completionTokens }) =>
  Math.ceil((promptTokens * rates.input + completionTokens * rates.output) / 1e6);

// A per-job offer has to cover the worst-case job: a prompt can't exceed maxPrompt tokens (one byte at least per token)
// plus chat-template overhead, and the reply is capped at maxTokens.
export const worstCase = config => ({ promptTokens: config.maxPrompt + TEMPLATE_TOKENS, completionTokens: config.maxTokens });

// Per-job offer price: worst-case upstream cost plus margin, rounded up to a whole atom (the node's old --upstream-cost).
export function offerPrice(config) {
  need(config.rates && config.margin !== undefined, 'offer price needs --cost IN,OUT and --margin PCT');
  const price = Math.ceil(usageCost(config.rates, worstCase(config)) * (10000 + Math.round(config.margin * 100)) / 10000);
  need(price >= 1 && price <= MAX_OFFER, 'upstream cost plus margin gives an offer outside 1..' + MAX_OFFER + ' atoms');
  return price;
}

const USAGE = 'usage: --url URL --model MODEL --key-file FILE [--max-prompt-bytes N] [--max-output-bytes N] [--cost IN,OUT --margin PCT]\n' +
  '       --print-offer --cost IN,OUT --margin PCT [--max-prompt-bytes N] [--max-output-bytes N]';

// Parses the command line into a connector config. Throws on anything wrong, before any job.
// --print-offer needs no upstream: it only prices the worst-case job.
export function configure(argv) {
  const { values: o } = parseArgs({ args: argv, options: {
    url: { type: 'string' }, model: { type: 'string' }, 'key-file': { type: 'string' },
    'max-prompt-bytes': { type: 'string' }, 'max-output-bytes': { type: 'string' },
    cost: { type: 'string' }, margin: { type: 'string' }, 'print-offer': { type: 'boolean' },
  } });
  need((o.cost === undefined) === (o.margin === undefined), 'provide --cost and --margin together');
  const rates = o.cost === undefined ? undefined : parseRates(o.cost);
  const margin = o.margin === undefined ? undefined : parseMargin(o.margin);
  const maxPrompt = limit(o['max-prompt-bytes'], DEFAULT_PROMPT, MAX_PROMPT_CEILING, '--max-prompt-bytes');
  const maxOutput = limit(o['max-output-bytes'], DEFAULT_OUTPUT, MAX_OUTPUT_CEILING, '--max-output-bytes');
  const maxTokens = Math.max(1, Math.floor(maxOutput / BYTES_PER_TOKEN));
  if (o['print-offer']) {
    need(rates, USAGE);
    return { printOffer: true, rates, margin, maxPrompt, maxOutput, maxTokens };
  }
  need(o.url && o.model && o['key-file'], USAGE);
  need(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/.test(o.model), 'expected an explicit model name');
  const key = readFileSync(o['key-file'], 'utf8').trim();
  need(/^[\x21-\x7e]{8,512}$/.test(key), 'upstream key file must hold one printable API key');
  // Offers state limits only when they differ from the protocol defaults, as the node's own adapters did.
  const details = { model: o.model,
    ...(maxPrompt === DEFAULT_PROMPT ? {} : { maxPromptBytes: maxPrompt }),
    ...(maxOutput === DEFAULT_OUTPUT ? {} : { maxOutputBytes: maxOutput }) };
  return { url: endpoint(o.url), model: o.model, key, maxPrompt, maxOutput, maxTokens, details, rates, margin };
}

export const describe = config => ({ type: 'describe', service: SERVICE, details: config.details, meters: ['unit:token'] });

export function problem(config, input) {
  if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'prompt' || typeof input.prompt !== 'string') return 'expected { prompt }';
  const size = bytes(input.prompt);
  return size >= 1 && size <= config.maxPrompt && input.prompt.isWellFormed() ? null : `prompt must be 1-${config.maxPrompt} UTF-8 bytes`;
}

function* pieces(text) {
  let chunk = '', size = 0;
  for (const char of text) {
    const n = bytes(char);
    if (size + n > MAX_PIECE) { yield chunk; chunk = ''; size = 0; }
    chunk += char;
    size += n;
  }
  if (chunk) yield chunk;
}

async function* sseData(body) {
  let pending = Buffer.alloc(0), total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    need(total <= TOTAL_LIMIT, 'oversized upstream stream');
    pending = Buffer.concat([pending, chunk]);
    for (let i; (i = pending.indexOf(10)) !== -1; ) {
      need(i <= LINE_LIMIT, 'oversized upstream event');
      const line = utf8.decode(pending.subarray(0, i)).replace(/\r$/, '');
      pending = pending.subarray(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trimStart(); // comments and other SSE fields carry no data
    }
    need(pending.length <= LINE_LIMIT, 'oversized upstream event');
  }
}

// Runs one job and calls send(message) for each reply. Never throws; resolves after `done` or `error`.
export async function run(config, { id, input, meter, limits }, send, signal = new AbortController().signal) {
  const error = problem(config, input);
  if (error) return send({ type: 'error', id, code: 'bad_input', message: error });
  const outLimit = Math.min(config.maxOutput, Number.isSafeInteger(limits?.maxOutputBytes) ? limits.maxOutputBytes : config.maxOutput);
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: { authorization: 'Bearer ' + config.key, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: input.prompt }],
        max_tokens: config.maxTokens, stream: true, stream_options: { include_usage: true } }),
    });
  } catch {
    if (!signal.aborted) send({ type: 'error', id, code: 'failed', message: 'upstream unreachable' });
    return;
  }
  let done = false, finished = false, size = 0, usage;
  try {
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim();
    need(response.status === 200, 'upstream refused the job (HTTP ' + response.status + ')');
    need(mime === 'text/event-stream' && response.body, 'upstream did not stream');
    for await (const data of sseData(response.body)) {
      need(!done, 'upstream event after [DONE]');
      if (data === '[DONE]') { done = true; continue; }
      const frame = JSON.parse(data);
      need(frame && typeof frame === 'object' && !Object.hasOwn(frame, 'error') && Array.isArray(frame.choices), 'invalid upstream frame');
      if (frame.usage) {
        const { prompt_tokens: p, completion_tokens: c } = frame.usage;
        need(Number.isSafeInteger(p) && p >= 0 && Number.isSafeInteger(c) && c >= 0, 'invalid upstream usage');
        usage = { promptTokens: p, completionTokens: c };
      }
      for (const choice of frame.choices) {
        need(choice?.index === 0, 'unexpected upstream choice');
        const text = choice.delta?.content ?? '';
        need(typeof text === 'string' && text.isWellFormed(), 'invalid upstream text');
        size += bytes(text);
        need(size <= outLimit, 'oversized upstream output');
        if (choice.finish_reason) finished = true;
        for (const piece of pieces(text)) if (!signal.aborted) send({ type: 'piece', id, text: piece });
      }
    }
    need(done && finished && size > 0, 'upstream stream ended without a complete result');
    if (signal.aborted) return;
    // Token counts and, with --cost, what the job cost upstream: never the prompt, output or key.
    if (usage) send({ type: 'event', id, event: { event: 'upstream-usage', ...usage,
      ...(config.rates ? { costAtoms: usageCost(config.rates, usage) } : {}) } });
    const tokens = usage ? usage.promptTokens + usage.completionTokens : 0;
    if (meter?.per === 'unit:token' && tokens > 0) send({ type: 'meter', id, quantity: tokens });
    send({ type: 'done', id });
  } catch (cause) {
    if (signal.aborted) return;
    const message = cause instanceof SyntaxError || cause instanceof TypeError ? 'invalid upstream stream' : cause.message;
    send({ type: 'error', id, code: 'failed', message });
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

// Serves JSON lines on `input`, writing replies with `write(line)`. Jobs run concurrently; cancel aborts one.
export async function serve(config, input, write) {
  const send = message => write(JSON.stringify(message) + '\n');
  const open = new Map();
  for await (const line of createInterface({ input })) {
    let m;
    try { m = JSON.parse(line); } catch { process.stderr.write('ignoring a line that is not JSON\n'); continue; }
    if (m?.type === 'describe') send(describe(config));
    else if (m?.type === 'validate') {
      const error = problem(config, m.input);
      send(error ? { type: 'error', id: m.id, code: 'bad_input', message: error } : { type: 'valid', id: m.id });
    } else if (m?.type === 'run') {
      const controller = new AbortController();
      open.set(m.id, controller);
      run(config, m, send, controller.signal).finally(() => { if (open.get(m.id) === controller) open.delete(m.id); });
    } else if (m?.type === 'cancel') {
      open.get(m.id)?.abort();
      open.delete(m.id);
    }
  }
}

const main = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (main) {
  let config;
  try {
    config = configure(process.argv.slice(2));
    if (config.printOffer) { process.stdout.write(offerPrice(config) + '\n'); process.exit(0); }
  } catch (error) { process.stderr.write(error.message + '\n'); process.exit(2); }
  await serve(config, process.stdin, line => process.stdout.write(line));
}
