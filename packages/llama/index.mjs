#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Sells one-prompt completions (inference/llama-local-v1) from a trusted local llama.cpp server on loopback. A
// child-process connector (SilkBroad/spec spec/connectors.md), replacing the node's built-in `serve --llama-model`:
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
//     --connector-cmd "npx silkbroad-connector-llama --model qwen2.5-0.5b --port 8080"
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const SERVICE = 'inference/llama-local-v1';
export const EXECUTION = 'llama-cpp-loopback';
const MAX_PROMPT = 512, MAX_OUTPUT = 4096, MAX_PIECE = 256, MAX_TOKENS = 32, TIMEOUT_MS = 20_000;
const LINE_LIMIT = 16 * 1024, TOTAL_LIMIT = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const fail = message => { throw new Error(message); };
const need = (ok, message) => ok || fail(message);
const bytes = text => Buffer.byteLength(text);

// Same rule as the node's inferenceTarget for llama.cpp: an explicit lowercase model alias.
export function modelAlias(model) {
  need(typeof model === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(model), 'expected explicit local llama.cpp model alias');
  return model;
}

const USAGE = 'usage: --model ALIAS --port PORT   (llama.cpp server on 127.0.0.1)';

export function configure(argv) {
  const { values: o } = parseArgs({ args: argv, options: { model: { type: 'string' }, port: { type: 'string' } } });
  need(o.model && o.port, USAGE);
  need(/^[1-9][0-9]{0,4}$/.test(o.port) && Number(o.port) <= 65535, 'llama.cpp port must be 1-65535');
  const model = modelAlias(o.model);
  return { model, url: new URL('http://127.0.0.1:' + o.port + '/v1/completions'), details: { execution: EXECUTION, model } };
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

// Yields the data of each server-sent event; a blank line ends an event, and each event has exactly one data line.
async function* events(body) {
  let pending = Buffer.alloc(0), total = 0, event;
  const lines = function* () {
    for (let i; (i = pending.indexOf(10)) !== -1; ) {
      need(i <= LINE_LIMIT, 'oversized local completion line');
      const line = utf8.decode(pending.subarray(0, i)).replace(/\r$/, '');
      pending = pending.subarray(i + 1);
      yield line;
    }
  };
  for await (const chunk of body) {
    total += chunk.length;
    need(total <= TOTAL_LIMIT, 'oversized local completion stream');
    pending = Buffer.concat([pending, chunk]);
    for (const line of lines()) {
      if (line) {
        need(event === undefined && line.startsWith('data: '), 'invalid completion event line');
        event = line.slice(6);
      } else if (event !== undefined) { yield event; event = undefined; }
    }
    need(pending.length <= LINE_LIMIT, 'oversized local completion line');
  }
  need(event === undefined && pending.length === 0, 'incomplete completion event');
}

// Runs one job and calls send(message) for each reply. Never throws; resolves after `done` or `error`.
export async function run(config, { id, input, meter, limits }, send, signal = new AbortController().signal) {
  const error = problem(input);
  if (error) return send({ type: 'error', id, code: 'bad_input', message: error });
  const outLimit = Math.min(MAX_OUTPUT, Number.isSafeInteger(limits?.maxOutputBytes) ? limits.maxOutputBytes : MAX_OUTPUT);
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.model, prompt: input.prompt, max_tokens: MAX_TOKENS, temperature: 0, stream: true,
        stream_options: { include_usage: true } }),
    });
  } catch {
    if (!signal.aborted) send({ type: 'error', id, code: 'failed', message: 'local llama.cpp unavailable' });
    return;
  }
  let streamId, finished = false, done = false, size = 0, tokens = 0;
  try {
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim();
    need(response.status === 200 && mime === 'text/event-stream' && response.body, 'local llama.cpp unavailable');
    for await (const value of events(response.body)) {
      need(!done, 'completion event after [DONE]');
      if (value === '[DONE]') { need(finished, 'completion ended without a finish reason'); done = true; continue; }
      const frame = JSON.parse(value);
      need(frame && !Object.hasOwn(frame, 'error') && frame.object === 'text_completion' && frame.model === config.model &&
        typeof frame.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(frame.id) && Array.isArray(frame.choices),
      'invalid local completion frame');
      streamId ??= frame.id;
      need(frame.id === streamId, 'invalid local completion frame');
      const usage = frame.usage;
      if (usage && typeof usage === 'object') {
        for (const n of [usage.prompt_tokens, usage.completion_tokens]) if (Number.isSafeInteger(n) && n > 0) tokens += n;
      }
      if (frame.choices.length === 0) { need(usage, 'invalid local completion frame'); continue; } // usage-only frame
      need(frame.choices.length === 1 && !finished, 'invalid local completion choice');
      const choice = frame.choices[0];
      need(choice?.index === 0 && typeof choice.text === 'string' && choice.text.isWellFormed() &&
        [null, 'length', 'stop'].includes(choice.finish_reason), 'invalid local completion choice');
      size += bytes(choice.text);
      need(size <= outLimit, 'oversized local completion');
      finished = choice.finish_reason !== null;
      for (const piece of pieces(choice.text)) if (!signal.aborted) send({ type: 'piece', id, text: piece });
    }
    need(done && size > 0, 'incomplete or empty completion');
    if (signal.aborted) return;
    if (meter?.per === 'unit:token' && tokens > 0) send({ type: 'meter', id, quantity: tokens });
    send({ type: 'done', id });
  } catch (cause) {
    if (signal.aborted) return;
    const message = cause instanceof SyntaxError || cause instanceof TypeError ? 'invalid local completion stream' : cause.message;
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
