#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Sells text embeddings (embeddings/bge-small-v1) from bge-small-en-v1.5 (MIT), run in-process on the seller's CPU.
// A child-process connector (SilkBroad/spec spec/connectors.md):
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 2 \
//     --connector-cmd "npx silkbroad-connector-embeddings"
// or as an HTTP connector (`--http PORT`, then --connector-url http://127.0.0.1:PORT), e.g. in its own container.
// Input { text } (1-8192 UTF-8 bytes); output one JSON object { model, dim, embedding }, the vector L2-normalized and
// rounded to 6 decimals. Deterministic, so a buyer can check a result by running the same model.
// The model loads lazily on the first job through @huggingface/transformers (install it next to this package).
// --embedder PATH swaps in any ES module exporting `embed(text) -> number[]` and optional `model`, `dim`.
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const SERVICE = 'embeddings/bge-small-v1';
export const MODEL = 'bge-small-en-v1.5';
export const HF_MODEL = 'Xenova/bge-small-en-v1.5';
export const DIM = 384;
export const MAX_TEXT = 8192, MAX_OUTPUT = 8192, MAX_PIECE = 256;

const fail = message => { throw new Error(message); };
const need = (ok, message) => ok || fail(message);

const USAGE = 'usage: [--embedder PATH] [--model-dir DIR] [--http PORT [--host HOST]]   (default: bge-small-en-v1.5 via @huggingface/transformers, JSON lines on stdin/stdout)';

// The default embedder: bge-small-en-v1.5 through transformers.js, CLS pooling + L2 normalization (the model card's recipe).
export function transformersEmbedder({ modelDir } = {}) {
  let pipe;
  return {
    model: MODEL, dim: DIM,
    async embed(text) {
      pipe ??= (async () => {
        let hf;
        try { hf = await import('@huggingface/transformers'); } catch { fail('embedder unavailable: install @huggingface/transformers'); }
        if (modelDir) { hf.env.localModelPath = modelDir; hf.env.allowRemoteModels = false; }
        return hf.pipeline('feature-extraction', HF_MODEL, { dtype: 'q8' });
      })();
      const out = await (await pipe)(text, { pooling: 'cls', normalize: true });
      return Array.from(out.data);
    },
  };
}

export async function configure(argv) {
  const { values: o } = parseArgs({ args: argv, options: { embedder: { type: 'string' }, 'model-dir': { type: 'string' },
    http: { type: 'string' }, host: { type: 'string' } } });
  need(!(o.embedder && o['model-dir']), USAGE);
  const port = o.http === undefined ? null : Number(o.http);
  need(port === null || (/^\d+$/.test(o.http) && port <= 65535), USAGE);
  need(port !== null || o.host === undefined, USAGE);
  const embedder = o.embedder ? await import(pathToFileURL(resolve(o.embedder)).href) : transformersEmbedder({ modelDir: o['model-dir'] });
  need(typeof embedder.embed === 'function', 'embedder module must export embed(text)');
  const model = embedder.model ?? MODEL, dim = embedder.dim ?? DIM;
  need(typeof model === 'string' && /^[\w.-]{1,64}$/.test(model) && Number.isSafeInteger(dim) && dim >= 1 && dim <= 1024, 'bad embedder model or dim');
  return { embed: text => embedder.embed(text), model, dim, details: { model, dim, maxTextBytes: MAX_TEXT, maxOutputBytes: MAX_OUTPUT },
    http: port === null ? null : { port, host: o.host ?? '127.0.0.1' } };
}

export const describe = config => ({ type: 'describe', service: SERVICE, details: config.details });

export function problem(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'text' || typeof input.text !== 'string') return 'expected { text }';
  const size = Buffer.byteLength(input.text);
  return size >= 1 && size <= MAX_TEXT && input.text.isWellFormed() ? null : `text must be 1-${MAX_TEXT} UTF-8 bytes`;
}

// L2-normalizes and rounds to 6 decimals, so the output is stable across runtimes and fits MAX_OUTPUT at dim 384.
export function encode(config, vector) {
  need(Array.isArray(vector) && vector.length === config.dim && vector.every(Number.isFinite), 'embedder returned a bad vector');
  const norm = Math.hypot(...vector);
  need(norm > 0, 'embedder returned a zero vector');
  const embedding = vector.map(x => Math.round((x / norm) * 1e6) / 1e6 || 0);
  return JSON.stringify({ model: config.model, dim: config.dim, embedding });
}

// Runs one job and calls send(message) for each reply. Never throws.
export async function run(config, { id, input, limits }, send, signal = new AbortController().signal) {
  const error = problem(input);
  if (error) return send({ type: 'error', id, code: 'bad_input', message: error });
  let text;
  try {
    text = encode(config, await config.embed(input.text));
    const limit = Number.isSafeInteger(limits?.maxOutputBytes) ? limits.maxOutputBytes : MAX_OUTPUT;
    need(text.length <= limit, 'embedding exceeds the output limit');
  } catch (cause) {
    if (!signal.aborted) send({ type: 'error', id, code: 'failed', message: String(cause?.message ?? cause).slice(0, 200) });
    return;
  }
  for (let i = 0; i < text.length && !signal.aborted; i += MAX_PIECE) send({ type: 'piece', id, text: text.slice(i, i + MAX_PIECE) });
  if (!signal.aborted) send({ type: 'done', id });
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

// The spec's HTTP transport: GET /describe; POST /validate and POST /run take one message and answer with JSON lines.
// Each request is one job; closing the /run connection cancels it. Resolves to the listening server.
export const MAX_BODY = 64 * 1024;
export function serveHTTP(config, { port = 0, host = '127.0.0.1' } = {}) {
  const server = createServer((req, res) => {
    const reply = (status, messages = []) => {
      res.writeHead(status, { 'content-type': 'application/x-ndjson' });
      res.end(messages.map(m => JSON.stringify(m) + '\n').join(''));
    };
    if (req.method === 'GET' && req.url === '/describe') return reply(200, [describe(config)]);
    const kind = req.method === 'POST' && (req.url === '/validate' || req.url === '/run') ? req.url.slice(1) : null;
    if (!kind) return reply(404);
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reply(413); req.destroy(); } else chunks.push(chunk);
    });
    req.on('end', () => {
      let m;
      try { m = JSON.parse(Buffer.concat(chunks).toString()); } catch { return reply(400); }
      if (m?.type !== kind || typeof m.id !== 'string') return reply(400);
      if (kind === 'validate') {
        const error = problem(m.input);
        return reply(200, [error ? { type: 'error', id: m.id, code: 'bad_input', message: error } : { type: 'valid', id: m.id }]);
      }
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableFinished) controller.abort(); });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.flushHeaders();
      void run(config, m, message => res.write(JSON.stringify(message) + '\n'), controller.signal).then(() => res.end());
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

const main = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (main) {
  let config;
  try { config = await configure(process.argv.slice(2)); } catch (error) { process.stderr.write(error.message + '\n'); process.exit(2); }
  if (config.http) {
    const server = await serveHTTP(config, config.http);
    const { address, port } = server.address();
    process.stderr.write(`listening on http://${address.includes(':') ? `[${address}]` : address}:${port}\n`);
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  } else await serve(config, process.stdin, line => process.stdout.write(line));
}
