// SPDX-License-Identifier: Apache-2.0
// Runs the connector as a child process with a fake embedder and checks the transcripts against the spec's checker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTranscript } from '../../test/spec/connector.mjs';
import { DIM, MAX_OUTPUT, configure, encode, problem, serveHTTP } from './index.mjs';

const BIN = fileURLToPath(new URL('./index.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-embedder.mjs', import.meta.url));
const run = (id, text, maxOutputBytes = MAX_OUTPUT) => ({ type: 'run', id, input: { text }, meter: null, limits: { maxOutputBytes } });

async function converse(messages, until) {
  const child = spawn(process.execPath, [BIN, '--embedder', FAKE], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [], replies = [];
  let check = () => {};
  createInterface({ input: child.stdout }).on('line', line => { lines.push('< ' + line); replies.push(JSON.parse(line)); check(); });
  const exited = new Promise((_, reject) => child.on('exit', () => reject(new Error(`connector exited after ${replies.length} replies`))));
  const reached = cond => Promise.race([exited, new Promise(resolve => { check = () => cond(replies) && resolve(); check(); })]);
  const send = m => { lines.push('> ' + JSON.stringify(m)); child.stdin.write(JSON.stringify(m) + '\n'); };
  try {
    send({ type: 'describe' });
    await reached(r => r.length >= 1);
    messages.forEach(send);
    await reached(until);
  } finally { child.stdin.end(); child.kill(); }
  checkTranscript(lines.join('\n'));
  return replies;
}
const ended = ids => replies => ids.every(id => replies.some(r => r.id === id && (r.type === 'done' || r.type === 'error')));
const output = (replies, id) => replies.filter(r => r.id === id && r.type === 'piece').map(r => r.text).join('');

test('describe, validate and one embedding that fits the offer limit', async () => {
  const replies = await converse([{ type: 'validate', id: 'v1', input: { text: 'hello' } }, run('j1', 'hello world')], ended(['j1']));
  assert.deepEqual(replies[0], { type: 'describe', service: 'embeddings/bge-small-v1',
    details: { model: 'fake-embed', dim: DIM, maxTextBytes: 8192, maxOutputBytes: MAX_OUTPUT } });
  assert.deepEqual(replies[1], { type: 'valid', id: 'v1' });
  assert.equal(replies.at(-1).type, 'done');
  assert.ok(replies.filter(r => r.type === 'piece').every(r => Buffer.byteLength(r.text) <= 256));
  const out = JSON.parse(output(replies, 'j1'));
  assert.equal(out.model, 'fake-embed');
  assert.equal(out.embedding.length, DIM);
  assert.ok(Math.abs(Math.hypot(...out.embedding) - 1) < 1e-4);
  assert.ok(Buffer.byteLength(output(replies, 'j1')) <= MAX_OUTPUT);
});

test('same text gives the same vector; bad input, a crash and a too-small limit are errors', async () => {
  const replies = await converse([run('a', 'same'), run('b', 'same'), run('c', ''), run('d', 'boom'), run('e', 'x', 100)],
    ended(['a', 'b', 'c', 'd', 'e']));
  assert.equal(output(replies, 'a'), output(replies, 'b'));
  const err = id => replies.find(r => r.id === id && r.type === 'error');
  assert.equal(err('c').code, 'bad_input');
  assert.equal(err('d').code, 'failed');
  assert.match(err('e').message, /output limit/);
});

test('cancel stops a slow job without a reply', async () => {
  const replies = await converse([run('s', 'slow'), { type: 'cancel', id: 's' }, run('t', 'next')], ended(['t']));
  assert.equal(replies.some(r => r.id === 's'), false);
});

test('input rules and worst-case output size at dim 384', () => {
  assert.equal(problem({ text: 'ok' }), null);
  assert.ok(problem({ text: 'x'.repeat(8193) }));
  assert.ok(problem({ text: 'a', extra: 1 }));
  const worst = encode({ model: 'bge-small-en-v1.5', dim: DIM }, Array.from({ length: DIM }, (_, i) => (i % 2 ? -1 : 1) * (1 + i / 1000)));
  assert.ok(Buffer.byteLength(worst) <= MAX_OUTPUT, `worst case ${Buffer.byteLength(worst)} bytes`);
  assert.throws(() => encode({ model: 'm', dim: 3 }, [0, 0, 0]), /zero vector/);
});

test('HTTP transport: describe, validate, run, errors, and a closed connection cancels', async () => {
  const config = await configure(['--embedder', FAKE, '--http', '0']);
  assert.deepEqual(config.http, { port: 0, host: '127.0.0.1' });
  const server = await serveHTTP(config, config.http);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lines = async response => (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  const post = (path, body, signal) => fetch(base + path, { method: 'POST', body: JSON.stringify(body), signal,
    headers: { 'content-type': 'application/json' } });
  try {
    const [d] = await lines(await fetch(base + '/describe'));
    assert.equal(d.service, 'embeddings/bge-small-v1');
    assert.deepEqual(await lines(await post('/validate', { type: 'validate', id: 'v', input: { text: 'hi' } })), [{ type: 'valid', id: 'v' }]);
    assert.equal((await lines(await post('/validate', { type: 'validate', id: 'w', input: { text: '' } })))[0].code, 'bad_input');
    const replies = await lines(await post('/run', run('j', 'hello world')));
    assert.equal(replies.at(-1).type, 'done');
    assert.equal(JSON.parse(output(replies, 'j')).embedding.length, DIM);
    assert.equal((await lines(await post('/run', run('k', 'boom')))).at(-1).code, 'failed');
    assert.equal((await post('/run', { type: 'validate', id: 'x' })).status, 400);
    assert.equal((await post('/run', run('y', 'x'.repeat(70_000)))).status, 413);
    assert.equal((await fetch(base + '/nope')).status, 404);
    const controller = new AbortController();
    const slow = await post('/run', run('s', 'slow'), controller.signal);
    assert.equal(slow.status, 200);
    controller.abort();
    assert.equal((await lines(await post('/run', run('t', 'after')))).at(-1).type, 'done');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('--http takes a port, --host only with --http', async () => {
  await assert.rejects(configure(['--embedder', FAKE, '--http', 'x']), /usage/);
  await assert.rejects(configure(['--embedder', FAKE, '--host', '0.0.0.0']), /usage/);
  assert.equal((await configure(['--embedder', FAKE])).http, null);
});
