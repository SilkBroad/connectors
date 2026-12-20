// SPDX-License-Identifier: Apache-2.0
// Runs the connector as a child process against a fake OpenAI-compatible upstream and checks the transcripts
// against the spec's checker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTranscript } from '../../test/spec/connector.mjs';
import { configure, endpoint, offerPrice } from './index.mjs';

const BIN = fileURLToPath(new URL('./index.mjs', import.meta.url));
const SECRET = 'sk-fixture-upstream-key-do-not-leak';
const MODEL = 'vendor/fixture-8b';
const sse = rows => rows.map(row => 'data: ' + (typeof row === 'string' ? row : JSON.stringify(row)) + '\n\n').join('');
const delta = (content, finish = null) => ({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] });
const run = (id, prompt, meter = null) => ({ type: 'run', id, input: { prompt }, meter, limits: { maxOutputBytes: 4096 } });

async function fakeUpstream(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ url: req.url, auth: req.headers.authorization, payload });
    const prompt = payload.messages[0].content;
    if (prompt === 'upstream error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad key ' + SECRET } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (prompt === 'truncated') return res.end(sse([delta('half')]));
    if (prompt === 'slow') { res.write(sse([delta('first ')])); return; } // never ends; the node cancels it
    res.write(': keep-alive\n\n');
    res.write(sse([delta('upstream '), delta('🦙 reply', 'stop')]));
    res.end(sse([{ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }, '[DONE]']));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { requests, url: 'http://127.0.0.1:' + server.address().port + '/v1' };
}

async function keyFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-upstream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'upstream.key');
  await writeFile(file, SECRET + '\n', { mode: 0o600 });
  return file;
}

// Starts the connector, sends `describe`, then `messages`, and returns the replies once `until(replies)` holds.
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

test('upstream URL must be HTTPS or loopback HTTP and carry no credentials', () => {
  assert.equal(endpoint('https://api.example.com/api/v1/').href, 'https://api.example.com/api/v1/chat/completions');
  for (const bad of ['http://api.example.com/v1', 'https://u:p@api.example.com/v1', 'https://a.example/v1?key=x', 'ftp://x'])
    assert.throws(() => endpoint(bad));
});

test('config states only non-default limits and scales max_tokens with the output limit', async t => {
  const file = await keyFile(t);
  const base = ['--url', 'https://api.example.com/v1', '--model', MODEL, '--key-file', file];
  assert.deepEqual(configure(base).details, { model: MODEL });
  const big = configure([...base, '--max-prompt-bytes', '2048', '--max-output-bytes', '8192']);
  assert.deepEqual(big.details, { model: MODEL, maxPromptBytes: 2048, maxOutputBytes: 8192 });
  assert.equal(big.maxTokens, 256);
  assert.throws(() => configure([...base.slice(0, 4)]), /usage/);
  assert.throws(() => configure([...base, '--max-output-bytes', '99999999']));
});

test('--cost and --margin price the worst-case job like the node did; --print-offer prints it', async t => {
  const file = await keyFile(t);
  const base = ['--url', 'https://api.example.com/v1', '--model', MODEL, '--key-file', file];
  // Same numbers as the node's offerPrice: 544 prompt + 128 completion tokens at $0.10/$0.40 per 1M, plus 20%.
  assert.equal(offerPrice(configure([...base, '--cost', '100000,400000', '--margin', '20'])), 128);
  assert.equal(offerPrice(configure(['--print-offer', '--cost', '3000000,15000000', '--margin', '30',
    '--max-prompt-bytes', '2048', '--max-output-bytes', '8192'])), 13104);
  assert.throws(() => configure([...base, '--cost', '1,2']), /together/);
  assert.throws(() => configure([...base, '--cost', '1', '--margin', '5']), /IN,OUT/);
  assert.throws(() => offerPrice(configure([...base, '--cost', '0,0', '--margin', '5'])), /outside/);
  assert.throws(() => configure(['--print-offer']), /usage/);
  const child = spawn(process.execPath, [BIN, '--print-offer', '--cost', '100000,400000', '--margin', '20'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  for await (const chunk of child.stdout) out += chunk;
  assert.equal(out, '128\n');
});

test('with --cost, upstream-usage carries the job cost in atoms', async t => {
  const upstream = await fakeUpstream(t);
  const args = ['--url', upstream.url, '--model', MODEL, '--key-file', await keyFile(t), '--cost', '1000000,2000000', '--margin', '10'];
  const replies = await converse(args, [run('c1', 'hello')], ended(['c1']));
  assert.deepEqual(replies.find(r => r.type === 'event').event,
    { event: 'upstream-usage', promptTokens: 7, completionTokens: 3, costAtoms: 13 });
});

test('metered run streams the reply, reports usage and bills tokens', async t => {
  const upstream = await fakeUpstream(t);
  const args = ['--url', upstream.url, '--model', MODEL, '--key-file', await keyFile(t)];
  const replies = await converse(args, [
    { type: 'validate', id: 'v1', input: { prompt: 'hello' } },
    run('j1', 'hello', { per: 'unit:token' }),
    run('j2', 'hello'),
  ], ended(['j1', 'j2']));
  assert.deepEqual(replies[0], { type: 'describe', service: 'inference/prompt-v1', details: { model: MODEL }, meters: ['unit:token'] });
  const of = id => replies.filter(r => r.id === id);
  assert.equal(of('j1').filter(r => r.type === 'piece').map(r => r.text).join(''), 'upstream 🦙 reply');
  assert.deepEqual(of('j1').filter(r => r.type === 'meter'), [{ type: 'meter', id: 'j1', quantity: 10 }]);
  assert.deepEqual(of('j1').find(r => r.type === 'event').event, { event: 'upstream-usage', promptTokens: 7, completionTokens: 3 });
  assert.equal(of('j2').some(r => r.type === 'meter'), false);
  assert.equal(upstream.requests[0].url, '/v1/chat/completions');
  assert.equal(upstream.requests[0].auth, 'Bearer ' + SECRET);
  assert.deepEqual({ ...upstream.requests[0].payload, messages: undefined },
    { model: MODEL, messages: undefined, max_tokens: 128, stream: true, stream_options: { include_usage: true } });
});

test('bad input is bad_input; upstream failures are failed and never echo the key', async t => {
  const upstream = await fakeUpstream(t);
  const args = ['--url', upstream.url, '--model', MODEL, '--key-file', await keyFile(t)];
  const replies = await converse(args, [
    { type: 'validate', id: 'b1', input: { prompt: '' } },
    run('b2', 'x'.repeat(513)),
    run('f1', 'upstream error'),
    run('f2', 'truncated'),
  ], ended(['b1', 'b2', 'f1', 'f2']));
  const errors = Object.fromEntries(replies.filter(r => r.type === 'error').map(r => [r.id, r]));
  assert.equal(errors.b1.code, 'bad_input');
  assert.equal(errors.b2.code, 'bad_input');
  assert.equal(errors.f1.code, 'failed');
  assert.equal(errors.f2.code, 'failed');
  for (const r of replies) assert.doesNotMatch(JSON.stringify(r), /sk-fixture/);
});

test('cancel stops a run; later jobs still work', async t => {
  const upstream = await fakeUpstream(t);
  const args = ['--url', upstream.url, '--model', MODEL, '--key-file', await keyFile(t)];
  const replies = await converse(args, [
    run('s1', 'slow'),
    async (send, reached) => { await reached(r => r.some(m => m.id === 's1' && m.type === 'piece')); send({ type: 'cancel', id: 's1' }); },
    run('n1', 'hello'),
  ], ended(['n1']));
  assert.equal(replies.filter(r => r.id === 's1').map(r => r.type).join(), 'piece');
});
