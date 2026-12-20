#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Counts words in a text. A child-process connector: JSON lines on stdin/stdout, as in SilkBroad/spec
// spec/connectors.md. Run it behind a seller node with
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
//     --connector-cmd "npx silkbroad-connector-word-count"
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const MAX_TEXT = 2048;
export const DESCRIBE = { type: 'describe', service: 'text/word-count-v1', details: { maxText: MAX_TEXT }, meters: ['unit:word'] };

function problem(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'text' || typeof input.text !== 'string') {
    return 'expected { text }';
  }
  const size = Buffer.byteLength(input.text);
  return size >= 1 && size <= MAX_TEXT ? null : `text must be 1-${MAX_TEXT} bytes`;
}

// The replies to one message from the node, in order.
export function answer(message) {
  if (message?.type === 'describe') return [DESCRIBE];
  if (message?.type !== 'validate' && message?.type !== 'run') return []; // cancel: every run ends at once
  const { id } = message;
  const error = problem(message.input);
  if (error) return [{ type: 'error', id, code: 'bad_input', message: error }];
  if (message.type === 'validate') return [{ type: 'valid', id }];
  const words = message.input.text.split(/\s+/).filter(Boolean).length;
  const metered = message.meter?.per === 'unit:word';
  return [
    ...(metered ? [{ type: 'meter', id, quantity: words }] : []),
    { type: 'event', id, event: { event: 'counted', words } },
    { type: 'piece', id, text: JSON.stringify({ words }) },
    { type: 'done', id },
  ];
}

const main = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (main) {
  for await (const line of createInterface({ input: process.stdin })) {
    let message;
    try { message = JSON.parse(line); } catch { process.stderr.write('ignoring a line that is not JSON\n'); continue; }
    for (const reply of answer(message)) process.stdout.write(JSON.stringify(reply) + '\n');
  }
}
