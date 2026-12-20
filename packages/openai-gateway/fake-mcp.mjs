// SPDX-License-Identifier: Apache-2.0
// Test double for `silkbroad mcp`: answers initialize, list_offers, buy_inference and get_receipt like the node does.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = process.argv[2];
const offers = [{ listing_id: 'l1', seller: 'S1', service: 'inference/prompt-v1', model: 'gpt-test', score: 0, price: 5, unit: 'credit' },
  { listing_id: 'l2', seller: 'S2', service: 'inference/mock-echo-v1', model: 'mock-echo', score: 0, price: 1, unit: 'credit' },
  { listing_id: 'l3', seller: 'S3', service: 'inference/prompt-v1', model: 'gpt-test', score: 0, price: 7, unit: 'credit' }];
const receipts = new Map();
let n = 0;
const ok = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
const bad = text => ({ content: [{ type: 'text', text }], isError: true });
function tool(name, args) {
  if (name === 'list_offers') return ok({ offers });
  if (name === 'get_receipt') return receipts.has(args.receipt_hash) ? ok(receipts.get(args.receipt_hash)) : bad('no receipt with that hash from this session');
  if (name !== 'buy_inference') return bad('unknown');
  if (!offers.some(o => o.model === args.model)) return bad(`no live pinned seller offers model ${args.model} (subscription offers need --pass)`);
  if (args.max_price !== undefined && args.max_price < 5) return bad(`cheapest offer costs 5, above the cap ${args.max_price}`);
  if (args.prompt === 'explode') return bad('purchase failed without a verified receipt; any partial output is unconfirmed and it was not retried: boom');
  const hash = String(++n).padStart(43, 'h');
  const record = { receipt_hash: hash, seller: 'S1', listing_id: 'l1', offer_price: 5, price: 5, settlement: 'simulated', output: 'echo: ' + args.prompt + ' STOP tail',
    receipt: { body: { simulatedCharged: 5, usage: { per: 'unit:token', quantity: 9 } } }, review: { reviewer: 'R', passes: true, receipt_hash: 'rv' } };
  receipts.set(hash, record);
  const { receipt, ...summary } = record;
  return ok(summary);
}
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (log) appendFileSync(log, line + '\n');
  if (message.id === undefined) return;
  const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } :
    message.method === 'tools/call' ? tool(message.params.name, message.params.arguments) : null;
  process.stdout.write(JSON.stringify(result ? { jsonrpc: '2.0', id: message.id, result } :
    { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }) + '\n');
});
