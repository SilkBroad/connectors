// SPDX-License-Identifier: Apache-2.0
// Runs the gateway bin against a fake buyer MCP server and checks the OpenAI-shaped answers.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRequest, cutAtStop, parseArgs, toolError } from './index.mjs';

const BIN = fileURLToPath(new URL('./index.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-mcp.mjs', import.meta.url));

async function gateway(t) {
  const log = join(mkdtempSync(join(tmpdir(), 'gw-')), 'mcp.log');
  const child = spawn(process.execPath, [BIN, '--', process.execPath, FAKE, log], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const [line] = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next().then(r => [r.value]);
  const { baseURL, status } = JSON.parse(line);
  assert.equal(status, 'listening');
  const post = (path, body) => fetch(baseURL + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { baseURL, post, calls: () => readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}

test('lists models and buys chat and legacy completions through buy_inference', async t => {
  const g = await gateway(t);
  const models = await (await fetch(g.baseURL + '/models')).json();
  assert.deepEqual(models.data.map(m => m.id), ['gpt-test', 'mock-echo']);
  assert.equal((await (await fetch(g.baseURL + '/models/gpt-test')).json()).id, 'gpt-test');
  assert.equal((await fetch(g.baseURL + '/models/nope')).status, 404);

  const chat = await (await g.post('/chat/completions', { model: 'gpt-test', max_price: 6, stop: ' STOP',
    messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }] })).json();
  assert.equal(chat.object, 'chat.completion');
  assert.equal(chat.choices[0].message.content, 'echo: system: be brief\nuser: hi');
  assert.deepEqual(chat.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 9 });
  assert.equal(chat.silkbroad.charged, 5);
  assert.equal(chat.silkbroad.listingId, 'l1');
  assert.equal(chat.silkbroad.price, 5);
  assert.equal(chat.silkbroad.review.receiptHash, 'rv');
  assert.equal(chat.id, 'chatcmpl-' + 'h'.repeat(29));
  const buy = g.calls().find(c => c.params?.name === 'buy_inference');
  assert.deepEqual(buy.params.arguments, { prompt: 'system: be brief\nuser: hi', model: 'gpt-test', max_price: 6 });

  const legacy = await (await g.post('/completions', { model: 'gpt-test', prompt: ['x'] })).json();
  assert.equal(legacy.object, 'text_completion');
  assert.equal(legacy.choices[0].text, 'echo: x STOP tail');
});

test('streams only verified output, with usage when asked', async t => {
  const g = await gateway(t);
  const res = await g.post('/chat/completions', { model: 'gpt-test', stream: true, stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'yo' }] });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const events = (await res.text()).trim().split('\n\n').map(e => e.slice('data: '.length));
  assert.equal(events.at(-1), '[DONE]');
  const chunks = events.slice(0, -1).map(e => JSON.parse(e));
  assert.equal(chunks.map(c => c.choices[0]?.delta?.content ?? '').join(''), 'echo: yo STOP tail');
  assert.equal(chunks.at(-2).choices[0].finish_reason, 'stop');
  assert.equal(chunks.at(-2).silkbroad.receiptHash.length, 43);
  assert.equal(chunks.at(-1).usage.total_tokens, 9);
});

test('maps MCP refusals and bad requests to OpenAI errors without buying', async t => {
  const g = await gateway(t);
  const error = async (path, body) => { const r = await g.post(path, body); return [r.status, (await r.json()).error.code]; };
  assert.deepEqual(await error('/chat/completions', { model: 'gone', messages: [{ role: 'user', content: 'a' }] }), [404, 'model_not_found']);
  assert.deepEqual(await error('/chat/completions', { model: 'gpt-test', max_price: 1, messages: [{ role: 'user', content: 'a' }] }), [402, 'cap_exceeded']);
  assert.deepEqual(await error('/chat/completions', { model: 'gpt-test', messages: [{ role: 'user', content: 'explode' }] }), [502, 'seller_failed']);
  assert.deepEqual(await error('/chat/completions', { model: 'gpt-test', tools: [{}], messages: [{ role: 'user', content: 'a' }] }), [400, 'unsupported_tools']);
  assert.deepEqual(await error('/chat/completions', { model: 'gpt-test', messages: [{ role: 'assistant', content: 'a' }] }), [400, 'invalid_messages']);
  assert.deepEqual(await error('/completions', { model: 'gpt-test', prompt: 'a', echo: true }), [400, 'unsupported_echo']);
  assert.deepEqual(await error('/nope', {}), [404, 'not_found']);
  const bought = g.calls().filter(c => c.params?.name === 'buy_inference').map(c => c.params.arguments.prompt);
  assert.deepEqual(bought, ['a', 'a', 'explode'], 'refused requests never reach buy_inference');
});

test('helpers', () => {
  assert.equal(cutAtStop('abcSTOPdef', ['ST', 'x']), 'abc');
  assert.throws(() => checkRequest({ model: 'm', messages: [{ role: 'user', content: 'a' }], response_format: { type: 'json_object' } }), /response_format/);
  assert.equal(toolError('pass_expired: old').code, 'pass_expired');
  assert.equal(toolError('purchase failed without a verified receipt; daily spend cap reached').status, 429);
  assert.deepEqual(parseArgs(['--bind', '127.0.0.1:9', '--', 'silkbroad', 'mcp']), { bind: '127.0.0.1:9', command: ['silkbroad', 'mcp'] });
  assert.throws(() => parseArgs(['silkbroad', 'mcp']), /usage/);
});
