#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Sells one-prompt completions (inference/ollama-v1) from a local Ollama daemon on loopback. A child-process connector
// (SilkBroad/spec spec/connectors.md), replacing the node's built-in `serve --ollama-model`:
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
//     --connector-cmd "npx silkbroad-connector-ollama --model llama3.2:1b"
// Only local models: cloud-backed tags are refused, and every request asks Ollama for MODEL:local, which current
// Ollama versions refuse for remote-backed aliases.
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const SERVICE = 'inference/ollama-v1';
export const EXECUTION = 'ollama-loopback';
const MAX_PROMPT = 512, MAX_OUTPUT = 4096, MAX_PIECE = 256, TIMEOUT_MS = 20_000;
const LINE_LIMIT = 16 * 1024, TOTAL_LIMIT = 64 * 1024;
const OPTIONS = Object.freeze({ num_ctx: 2048, num_predict: 128, temperature: 0 });
const utf8 = new TextDecoder('utf-8', { fatal: true });

const fail = message => { throw new Error(message); };
const need = (ok, message) => ok || fail(message);
const bytes = text => Buffer.byteLength(text);

// Same rule as the node's validateOllamaModel: NAME:TAG, no cloud tag, no explicit :local.
export function localModel(model) {
  need(typeof model === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}:[a-z0-9][a-z0-9._-]{0,30}$/i.test(model) &&
    !/(^|[.:_-])cloud($|[.:_-])/i.test(model) && !/:local$/i.test(model), 'expected a local Ollama model with an explicit tag');
  return model;
}

const USAGE = 'usage: --model NAME:TAG [--port PORT]   (Ollama on 127.0.0.1, default port 11434)';

export function configure(argv) {
  const { values: o } = parseArgs({ args: argv, options: { model: { type: 'string' }, port: { type: 'string' } } });
  need(o.model, USAGE);
  const port = o.port ?? '11434';
  need(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535, 'Ollama port must be 1-65535');
  const model = localModel(o.model);
  return { model, url: new URL('http://127.0.0.1:' + port + '/api/generate'), details: { execution: EXECUTION, model } };
}

export const describe = config => ({ type: 'describe', service: SERVICE, details: config.details, meters: ['unit:token'] });

export function problem(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'prompt' || typeof input.prompt !== 'string') return 'expected { prompt }';
  const size = bytes(input.prompt);
  return size >= 1 && size <= MAX_PROMPT && input.prompt.isWellFormed() ? null : `prompt must be 1-${MAX_PROMPT} UTF-8 bytes`;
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

async function* ndjson(body) {
  let pending = Buffer.alloc(0), total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    need(total <= TOTAL_LIMIT, 'oversized local Ollama stream');
    pending = Buffer.concat([pending, chunk]);
    for (let i; (i = pending.indexOf(10)) !== -1; ) {
      need(i <= LINE_LIMIT, 'oversized local Ollama line');
      const line = utf8.decode(pending.subarray(0, i)).trim();
      pending = pending.subarray(i + 1);
      if (line) yield JSON.parse(line);
    }
    need(pending.length <= LINE_LIMIT, 'oversized local Ollama line');
  }
  const rest = utf8.decode(pending).trim();
  if (rest) yield JSON.parse(rest);
}

// Runs one job and calls send(message) for each reply. Never throws; resolves after `done` or `error`.
export async function run(config, { id, input, meter, limits }, send, signal = new AbortController().signal) {
  const error = problem(input);
  if (error) return send({ type: 'error', id, code: 'bad_input', message: error });
  const outLimit = Math.min(MAX_OUTPUT, Number.isSafeInteger(limits?.maxOutputBytes) ? limits.maxOutputBytes : MAX_OUTPUT);
  const upstreamModel = config.model + ':local';
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: upstreamModel, prompt: input.prompt, stream: true, think: false, options: OPTIONS }),
    });
  } catch {
    if (!signal.aborted) send({ type: 'error', id, code: 'failed', message: 'local Ollama unavailable' });
    return;
  }
  let done = false, size = 0, tokens = 0;
  try {
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim();
    need(response.status === 200 && mime === 'application/x-ndjson' && response.body, 'local Ollama unavailable');
    for await (const row of ndjson(response.body)) {
      need(!done && row && typeof row === 'object' && !Object.hasOwn(row, 'error') &&
        row.model === upstreamModel && !row.remote_host && !row.remote_model &&
        typeof row.done === 'boolean' && typeof row.response === 'string' && row.response.isWellFormed(),
      'invalid local Ollama stream');
      done = row.done;
      size += bytes(row.response);
      need(size <= outLimit, 'oversized local Ollama output');
      for (const piece of pieces(row.response)) if (!signal.aborted) send({ type: 'piece', id, text: piece });
      if (done) for (const n of [row.prompt_eval_count, row.eval_count]) if (Number.isSafeInteger(n) && n > 0) tokens += n;
    }
    need(done && size > 0, 'local Ollama stream ended without a complete result');
    if (signal.aborted) return;
    if (meter?.per === 'unit:token' && tokens > 0) send({ type: 'meter', id, quantity: tokens });
    send({ type: 'done', id });
  } catch (cause) {
    if (signal.aborted) return;
    const message = cause instanceof SyntaxError || cause instanceof TypeError ? 'invalid local Ollama stream' : cause.message;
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
      const error = problem(m.input);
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
  try { config = configure(process.argv.slice(2)); } catch (error) { process.stderr.write(error.message + '\n'); process.exit(2); }
  await serve(config, process.stdin, line => process.stdout.write(line));
}
