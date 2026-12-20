// SPDX-License-Identifier: Apache-2.0
// Runs the connector as a child process against a fake local llama.cpp server and checks the transcripts against the spec's checker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTranscript } from '../../test/spec/connector.mjs';
import { configure, modelAlias } from './index.mjs';

const BIN = fileURLToPath(new URL('./index.mjs', import.meta.url));
const MODEL = 'qwen2.5-0.5b';
const frame = (text, finish = null, extra = {}) => 'data: ' + JSON.stringify({ id: 'cmpl-1', object: 'text_completion', model: MODEL,
  choices: [{ index: 0, text, finish_reason: finish }], ...extra }) + '\n\n';
const usage = 'data: ' + JSON.stringify({ id: 'cmpl-1', object: 'text_completion', model: MODEL, choices: [],
  usage: { prompt_tokens: 6, completion_tokens: 4 } }) + '\n\n';
const run = (id, prompt, meter = null) => ({ type: 'run', id, input: { prompt }, meter, limits: { maxOutputBytes: 4096 } });

async function fakeLlama(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ url: req.url, payload });
    if (payload.prompt === 'down') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"loading"}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (payload.prompt === 'truncated') return res.end(frame('half'));
    if (payload.prompt === 'nofinish') return res.end(frame('x') + 'data: [DONE]\n\n');
    if (payload.prompt === 'othermodel') return res.end(frame('x', 'stop', { model: 'other' }) + 'data: [DONE]\n\n');
    if (payload.prompt === 'slow') { res.write(frame('first ')); return; } // never ends; the node cancels it
    res.write(frame('local '));
    res.end(frame('🦙 reply', 'stop') + usage + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { requests, port: String(server.address().port) };
}

async function converse(args, messages, until) {
  const child = spawn(process.execPath, [BIN, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [], replies = [];
  let check = () => {};
  createInterface({ input: child.stdout }).on('line', line => { lines.push('< ' + line); replies.push(JSON.parse(line)); check(); });
  const exited = new Promise((_, reject) => child.on('exit', () => reject(new Error(`connector exited after ${replies.length} replies`))));
  const reached = cond => Promise.race([exited, new Promise(resolve => { check = () => cond(replies) && resolve(); check(); })]);
  const send = m => { lines.push('> ' + JSON.stringify(m)); child.stdin.write(JSON.stringify(m) + '\n'); };
  try {
    send({ type: 'describe' });
    await reached(r => r.length >= 1);
    for (const m of messages) typeof m === 'function' ? await m(send, reached) : send(m);
    await reached(until);
  } finally { child.stdin.end(); child.kill(); }
  checkTranscript(lines.join('\n'));
  return replies;
}
const ended = ids => replies => ids.every(id => replies.some(r => r.id === id && (r.type === 'done' || r.type === 'error')));

test('only explicit lowercase aliases and numeric ports', () => {
  assert.equal(modelAlias('qwen2.5-0.5b'), 'qwen2.5-0.5b');
  for (const bad of ['Qwen', 'a/b', '', '-x']) assert.throws(() => modelAlias(bad));
  assert.equal(configure(['--model', MODEL, '--port', '8080']).url.href, 'http://127.0.0.1:8080/v1/completions');
  assert.throws(() => configure(['--model', MODEL, '--port', '0']));
  assert.throws(() => configure(['--model', MODEL]), /usage/);
});

test('metered run streams the reply and bills tokens; offer details match the old built-in adapter', async t => {
  const llama = await fakeLlama(t);
  const replies = await converse(['--model', MODEL, '--port', llama.port], [
    { type: 'validate', id: 'v1', input: { prompt: 'hello' } },
    run('j1', 'hello', { per: 'unit:token' }),
    run('j2', 'hello'),
  ], ended(['j1', 'j2']));
  assert.deepEqual(replies[0], { type: 'describe', service: 'inference/llama-local-v1',
    details: { execution: 'llama-cpp-loopback', model: MODEL }, meters: ['unit:token'] });
  const of = id => replies.filter(r => r.id === id);
  assert.equal(of('j1').filter(r => r.type === 'piece').map(r => r.text).join(''), 'local 🦙 reply');
  assert.deepEqual(of('j1').filter(r => r.type === 'meter'), [{ type: 'meter', id: 'j1', quantity: 10 }]);
  assert.equal(of('j2').some(r => r.type === 'meter'), false);
  assert.equal(llama.requests[0].url, '/v1/completions');
  assert.deepEqual(llama.requests[0].payload, { model: MODEL, prompt: 'hello', max_tokens: 32, temperature: 0, stream: true,
    stream_options: { include_usage: true } });
});

test('bad input is bad_input; unavailable, truncated, unfinished or wrong-model streams fail', async t => {
  const llama = await fakeLlama(t);
  const replies = await converse(['--model', MODEL, '--port', llama.port], [
    { type: 'validate', id: 'b1', input: { prompt: '' } },
    run('b2', 'x'.repeat(513)),
    run('f1', 'down'),
    run('f2', 'truncated'),
    run('f3', 'nofinish'),
    run('f4', 'othermodel'),
  ], ended(['b1', 'b2', 'f1', 'f2', 'f3', 'f4']));
  const errors = Object.fromEntries(replies.filter(r => r.type === 'error').map(r => [r.id, r.code]));
  assert.deepEqual(errors, { b1: 'bad_input', b2: 'bad_input', f1: 'failed', f2: 'failed', f3: 'failed', f4: 'failed' });
});

test('cancel stops a run; later jobs still work', async t => {
  const llama = await fakeLlama(t);
  const replies = await converse(['--model', MODEL, '--port', llama.port], [
    run('s1', 'slow'),
    async (send, reached) => { await reached(r => r.some(m => m.id === 's1' && m.type === 'piece')); send({ type: 'cancel', id: 's1' }); },
    run('n1', 'hello'),
  ], ended(['n1']));
  assert.equal(replies.filter(r => r.id === 's1').map(r => r.type).join(), 'piece');
});
