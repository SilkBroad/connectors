#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// OpenAI-compatible local gateway (#246). It holds no keys, offers or payments: every request becomes a tool call on a
// SilkBroad buyer MCP server (`silkbroad mcp ...`, newline-delimited JSON-RPC over stdio) that it runs as a child.
// That server keeps the trust rules (pinned sellers, caps, signed receipts, no retries) and the options (--pay,
// --pass, --review-with, --escrow-reviewer, spend caps, reports). GET /v1/models = list_offers, completions = buy_inference.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

// The node's largest prompt ceiling; the MCP server checks each offer's own limit.
export const MAX_PROMPT_CEILING = 1_048_576;
// Room for a 1 MB prompt even when JSON escaping grows it.
const MAX_REQUEST = 4 * 1024 * 1024;
const MAX_CREDITS = 1_000_000_000;

export class GatewayError extends Error {
  constructor(status, type, code, message) { super(message); this.status = status; this.type = type; this.code = code; }
}
const fail = (status, type, code, message) => { throw new GatewayError(status, type, code, message); };
const errorBody = error => ({ error: { message: error.message, type: error.type, param: null, code: error.code } });

// Only a receipt metered per token (`serve --per unit:token`) states a token count, and it is the seller's signed
// total: the prompt/completion split is unknown, so those stay 0.
export function usageOf(receipt) {
  const usage = receipt?.body?.usage;
  const total = usage?.per === 'unit:token' ? usage.quantity : 0;
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: total };
}

// Flatten an OpenAI messages array into the seller's single prompt.
export function promptFrom(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 16)
    fail(400, 'invalid_request_error', 'invalid_messages', 'messages must be a non-empty array of at most 16 items');
  const lines = messages.map(m => {
    if (!m || typeof m !== 'object' || !['system', 'user', 'assistant'].includes(m.role))
      fail(400, 'invalid_request_error', 'invalid_messages', 'each message needs role system, user or assistant');
    const content = typeof m.content === 'string' ? m.content :
      Array.isArray(m.content) && m.content.every(p => p?.type === 'text' && typeof p.text === 'string') ?
        m.content.map(p => p.text).join('') : null;
    if (content === null) fail(400, 'invalid_request_error', 'unsupported_content', 'only text message content is supported');
    return { role: m.role, content };
  });
  if (lines.at(-1).role !== 'user') fail(400, 'invalid_request_error', 'invalid_messages', 'the last message must be from the user');
  const prompt = lines.length === 1 ? lines[0].content : lines.map(l => l.role + ': ' + l.content).join('\n');
  const bytes = Buffer.byteLength(prompt);
  if (bytes < 1 || bytes > MAX_PROMPT_CEILING)
    fail(400, 'invalid_request_error', 'context_length_exceeded', `prompt must be 1-${MAX_PROMPT_CEILING} UTF-8 bytes, got ${bytes}`);
  return prompt;
}

// The legacy text-completions prompt is one string (or a one-item array) sent as a single user message.
export function legacyPrompt(request) {
  if (request.echo === true) fail(400, 'invalid_request_error', 'unsupported_echo', 'echo is not supported');
  if (request.suffix !== undefined && request.suffix !== null && request.suffix !== '')
    fail(400, 'invalid_request_error', 'unsupported_suffix', 'suffix is not supported');
  if (request.best_of !== undefined && request.best_of !== null && request.best_of !== 1)
    fail(400, 'invalid_request_error', 'unsupported_best_of', 'only best_of=1 is supported');
  const prompt = Array.isArray(request.prompt) && request.prompt.length === 1 ? request.prompt[0] : request.prompt;
  if (typeof prompt !== 'string')
    fail(400, 'invalid_request_error', 'invalid_prompt', 'prompt must be one string (token arrays and several prompts are not supported)');
  return promptFrom([{ role: 'user', content: prompt }]);
}

// OpenAI `stop` sequences. The gateway cuts what it returns; the seller's signed output, receipt and reviews stay whole.
export function stopsFrom(stop) {
  if (stop === undefined || stop === null) return [];
  const list = typeof stop === 'string' ? [stop] : stop;
  if (!Array.isArray(list) || list.length < 1 || list.length > 4 || !list.every(s => typeof s === 'string' && s.length > 0 && s.length <= 256))
    fail(400, 'invalid_request_error', 'invalid_stop', 'stop must be a non-empty string or an array of 1-4 non-empty strings');
  return list;
}
export function cutAtStop(text, stops) {
  const at = Math.min(...stops.map(s => { const i = text.indexOf(s); return i < 0 ? Infinity : i; }));
  return at === Infinity ? text : text.slice(0, at);
}

// Options the gateway cannot honour are refused before any job is bought, never silently dropped.
export function checkRequest(request, legacy = false) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) fail(400, 'invalid_request_error', 'invalid_json', 'expected a JSON object');
  if (typeof request.model !== 'string' || !request.model) fail(400, 'invalid_request_error', 'invalid_model', 'model is required');
  if (request.n !== undefined && request.n !== null && request.n !== 1) fail(400, 'invalid_request_error', 'unsupported_n', 'only n=1 is supported');
  if (request.stream_options !== undefined && request.stream_options !== null &&
    (typeof request.stream_options !== 'object' || request.stream !== true))
    fail(400, 'invalid_request_error', 'invalid_stream_options', 'stream_options is only allowed with stream: true');
  const off = v => v === undefined || v === null || v === false || v === 0;
  const rf = request.response_format;
  if (rf !== undefined && rf !== null && !(typeof rf === 'object' && rf.type === 'text'))
    fail(400, 'invalid_request_error', 'unsupported_response_format', 'only response_format {"type": "text"} is supported; sellers return plain text');
  if (!off(request.logprobs) || !off(request.top_logprobs)) fail(400, 'invalid_request_error', 'unsupported_logprobs', 'logprobs are not supported');
  const callOff = v => v === undefined || v === null || v === 'none' || v === 'auto';
  if (request.tools?.length || request.functions?.length || !callOff(request.function_call) || !callOff(request.tool_choice))
    fail(400, 'invalid_request_error', 'unsupported_tools', 'tools and function calling are not supported');
  if (request.max_price !== undefined && (!Number.isInteger(request.max_price) || request.max_price < 0 || request.max_price > MAX_CREDITS))
    fail(400, 'invalid_request_error', 'invalid_max_price', 'max_price must be a non-negative integer');
  return { prompt: legacy ? legacyPrompt(request) : promptFrom(request.messages), stops: stopsFrom(request.stop) };
}

// An MCP tool error (text) as an OpenAI error. Nothing was bought unless the text says the purchase failed.
export function toolError(text) {
  if (/^pass_(expired|refused)/.test(text)) return new GatewayError(402, 'insufficient_quota', text.slice(0, text.indexOf(':')), text);
  if (/above the cap/.test(text)) return new GatewayError(402, 'insufficient_quota', 'cap_exceeded', text);
  if (/daily (spend )?cap/.test(text)) return new GatewayError(429, 'insufficient_quota', 'daily_cap_reached', text);
  if (/UTF-8 bytes/.test(text)) return new GatewayError(400, 'invalid_request_error', 'context_length_exceeded', text);
  if (/^max_price/.test(text)) return new GatewayError(400, 'invalid_request_error', 'invalid_max_price', text);
  if (/no live|has no live/.test(text)) return new GatewayError(404, 'invalid_request_error', 'model_not_found', text);
  return new GatewayError(502, 'api_error', 'seller_failed', text);
}

// The buyer MCP server as a child process; JSON-RPC requests are matched to replies by id, so calls may overlap.
export async function startMcp(command, { stderr = 'inherit' } = {}) {
  const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', stderr] });
  const waiting = new Map();
  let next = 1, closed = null;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const entry = waiting.get(message?.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.error) entry.reject(new Error('mcp: ' + message.error.message)); else entry.resolve(message.result);
  });
  const end = error => { closed = error; for (const entry of waiting.values()) entry.reject(error); waiting.clear(); };
  child.on('error', error => end(new Error('mcp server failed to start: ' + error.message)));
  child.on('exit', code => end(new Error('mcp server exited with code ' + code)));
  child.stdin.on('error', () => {});
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) return reject(closed);
    const id = next++;
    waiting.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'silkbroad-openai-gateway', version: '0.1.0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  // A tool result's structured value, or a GatewayError built from its error text.
  const call = async (name, args) => {
    const result = await request('tools/call', { name, arguments: args });
    if (result?.isError) throw toolError(result.content?.map(c => c.text).join('') ?? 'tool failed');
    return result.structuredContent;
  };
  return { call, stop: () => { child.stdin.end(); child.kill(); } };
}

// Models offered by the buyer's pinned sellers (list_offers already applies pass, reports and trust lists).
export function modelsFrom(offers, created) {
  const ids = [...new Set((offers ?? []).map(o => o.model).filter(m => typeof m === 'string'))].sort();
  return ids.map(id => ({ id, object: 'model', created, owned_by: 'silkbroad' }));
}

// The buy's SilkBroad facts, named as the node's built-in gateway named them.
function silkbroadOf(bought) {
  const out = { seller: bought.seller, charged: bought.price, receiptHash: bought.receipt_hash, settlement: bought.settlement };
  if (bought.listing_id !== undefined) out.listingId = bought.listing_id;
  if (bought.offer_price !== undefined) out.price = bought.offer_price;
  if (bought.route) out.route = bought.route;
  if (bought.pass_expires_at !== undefined) out.passExpiresAt = bought.pass_expires_at;
  if (bought.review) out.review = { ...bought.review };
  if (out.review?.receipt_hash) { out.review.receiptHash = out.review.receipt_hash; delete out.review.receipt_hash; }
  if (bought.escrow_verdict) out.escrowVerdict = bought.escrow_verdict;
  if (bought.escrow_refund) out.escrowRefund = bought.escrow_refund;
  return out;
}

export async function startGateway({ mcp, listen = '127.0.0.1:0' }) {
  const [host, port] = listen.split(':');
  if (host !== '127.0.0.1' || !/^\d{1,5}$/.test(port)) throw new Error('gateway binds only to 127.0.0.1:PORT');
  const started = Math.floor(Date.now() / 1000);
  const models = async () => modelsFrom((await mcp.call('list_offers', {})).offers ?? [], started);

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST) fail(413, 'invalid_request_error', 'invalid_json', 'request body must be JSON of at most 4 MiB');
      chunks.push(chunk);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch {
      fail(400, 'invalid_request_error', 'invalid_json', 'request body must be JSON of at most 4 MiB');
    }
  }

  async function complete(req, res, legacy) {
    const request = await readBody(req);
    const { prompt, stops } = checkRequest(request, legacy);
    const bought = await mcp.call('buy_inference', { prompt, model: request.model,
      ...(request.max_price !== undefined ? { max_price: request.max_price } : {}) });
    let receipt;
    try { receipt = (await mcp.call('get_receipt', { receipt_hash: bought.receipt_hash })).receipt; } catch { receipt = undefined; }
    const text = cutAtStop(bought.output, stops);
    const base = { id: (legacy ? 'cmpl-' : 'chatcmpl-') + bought.receipt_hash.slice(0, 29), created: Math.floor(Date.now() / 1000), model: request.model };
    const silkbroad = silkbroadOf(bought);
    if (request.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ...base, object: legacy ? 'text_completion' : 'chat.completion',
        choices: [legacy ? { index: 0, text, logprobs: null, finish_reason: 'stop' } :
          { index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: usageOf(receipt), silkbroad }));
      return;
    }
    // Streams open only once the seller's receipt is verified, so no unconfirmed text is ever sent.
    const object = legacy ? 'text_completion' : 'chat.completion.chunk';
    const chunk = (d, finish = null) => ({ ...base, object, choices: [legacy ?
      { index: 0, text: d.content ?? '', logprobs: null, finish_reason: finish } : { index: 0, delta: d, finish_reason: finish }] });
    const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'close' });
    if (!legacy) send(chunk({ role: 'assistant', content: '' }));
    if (text) send(chunk({ content: text }));
    send({ ...chunk({}, 'stop'), silkbroad });
    if (request.stream_options?.include_usage === true) send({ ...base, object, choices: [], usage: usageOf(receipt) });
    res.end('data: [DONE]\n\n');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://gateway').pathname;
      if (req.method === 'GET' && path === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ object: 'list', data: await models() }));
      } else if (req.method === 'GET' && path.startsWith('/v1/models/')) {
        let id;
        try { id = decodeURIComponent(path.slice('/v1/models/'.length)); } catch { id = ''; }
        const model = (await models()).find(m => m.id === id);
        if (!model) fail(404, 'invalid_request_error', 'model_not_found', `model ${JSON.stringify(id)} is not offered by a pinned seller`);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(model));
      } else if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/completions')) {
        await complete(req, res, path === '/v1/completions');
      } else fail(404, 'invalid_request_error', 'not_found', 'unknown route ' + req.method + ' ' + path);
    } catch (raw) {
      const error = raw instanceof GatewayError ? raw : new GatewayError(502, 'api_error', 'gateway_error', raw.message);
      if (res.headersSent) { res.end(); return; }
      res.writeHead(error.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(errorBody(error)));
    }
  });
  server.listen(Number(port), host);
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return { origin: 'http://127.0.0.1:' + server.address().port,
    stop: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

const USAGE = 'usage: silkbroad-openai-gateway [--bind 127.0.0.1:PORT] -- silkbroad mcp --node URL --key FILE --peer KEY@URL --cap N [...]';

export function parseArgs(argv) {
  const split = argv.indexOf('--');
  if (split < 0 || split === argv.length - 1) throw new Error(USAGE);
  const own = argv.slice(0, split);
  let bind = '127.0.0.1:0';
  for (let i = 0; i < own.length; i += 2) {
    if (own[i] === '--bind' && own[i + 1]) bind = own[i + 1]; else throw new Error(USAGE);
  }
  return { bind, command: argv.slice(split + 1) };
}

async function main() {
  const { bind, command } = parseArgs(process.argv.slice(2));
  const mcp = await startMcp(command);
  const gateway = await startGateway({ mcp, listen: bind });
  process.stdout.write(JSON.stringify({ origin: gateway.origin, baseURL: gateway.origin + '/v1', status: 'listening' }) + '\n');
  const stop = () => { mcp.stop(); void gateway.stop(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const self = (() => { try { return realpathSync(fileURLToPath(import.meta.url)); } catch { return ''; } })();
if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]); } catch { return ''; } })() === self) {
  main().catch(error => { process.stderr.write(error.message + '\n'); process.exit(1); });
}
