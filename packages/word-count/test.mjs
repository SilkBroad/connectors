// SPDX-License-Identifier: Apache-2.0
// Runs the connector as a child process and checks what it says against the spec's transcript checker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTranscript } from '../../test/spec/connector.mjs';

const BIN = fileURLToPath(new URL('./index.mjs', import.meta.url));
const run = (id, text, meter = null) => ({ type: 'run', id, input: { text }, meter, limits: { maxOutputBytes: 4096 } });

// Starts a connector, sends `describe` and waits for its answer (as the node does), then sends `messages`, waits for
// `count` more replies and returns all replies after the transcript passes the spec checker.
async function converse(messages, count) {
  const child = spawn(process.execPath, [BIN], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [], replies = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push('< ' + line);
    replies.push(JSON.parse(line));
    for (const w of waiters.filter(w => replies.length >= w.n)) w.resolve();
  });
  const exited = new Promise((_, reject) => child.on('exit', () => reject(new Error(`connector exited after ${replies.length} replies`))));
  const replied = n => Promise.race([exited, new Promise(resolve => waiters.push({ n, resolve }))]);
  const send = message => { lines.push('> ' + JSON.stringify(message)); child.stdin.write(JSON.stringify(message) + '\n'); };
  try {
    send({ type: 'describe' });
    await replied(1);
    messages.forEach(send);
    await replied(1 + count);
  } finally { child.stdin.end(); }
  checkTranscript(lines.join('\n'));
  return replies;
}

test('metered run matches the spec example', async () => {
  const replies = await converse([
    { type: 'validate', id: 'v1', input: { text: 'hello big world' } },
    run('j1', 'hello big world', { per: 'unit:word' }),
  ], 5);
  assert.deepEqual(replies[0], { type: 'describe', service: 'text/word-count-v1', details: { maxText: 2048 }, meters: ['unit:word'] });
  assert.deepEqual(replies.slice(1).map(r => r.type), ['valid', 'meter', 'event', 'piece', 'done']);
  assert.equal(replies[2].quantity, 3);
  assert.equal(replies[4].text, '{"words":3}');
});

test('unmetered and metered jobs side by side; only the metered one meters', async () => {
  const replies = await converse([run('a', 'one two'), run('b', 'three', { per: 'unit:word' })], 7);
  assert.deepEqual(replies.filter(r => r.type === 'meter'), [{ type: 'meter', id: 'b', quantity: 1 }]);
  assert.deepEqual(replies.filter(r => r.type === 'done').map(r => r.id), ['a', 'b']);
});

test('bad input is a bad_input error, for validate and run alike', async () => {
  const big = 'x'.repeat(2049);
  const replies = await converse([
    { type: 'validate', id: 'e1', input: { text: '' } },
    { type: 'validate', id: 'e2', input: { text: 'ok', extra: 1 } },
    run('e3', big),
  ], 3);
  assert.deepEqual(replies.slice(1).map(r => [r.id, r.type, r.code]), [['e1', 'error', 'bad_input'], ['e2', 'error', 'bad_input'], ['e3', 'error', 'bad_input']]);
});

test('cancel and lines that are not JSON do not stop the connector', async () => {
  const child = spawn(process.execPath, [BIN], { stdio: ['pipe', 'pipe', 'ignore'] });
  const first = new Promise(resolve => createInterface({ input: child.stdout }).once('line', resolve));
  child.stdin.write('not json\n{"type":"cancel","id":"x"}\n{"type":"describe"}\n');
  assert.equal(JSON.parse(await first).service, 'text/word-count-v1');
  child.stdin.end();
});
