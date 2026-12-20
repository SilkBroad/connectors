// SPDX-License-Identifier: Apache-2.0
// Test embedder: a deterministic 384-dim vector from the text's bytes. "boom" fails; "slow" never resolves.
export const model = 'fake-embed', dim = 384;
export async function embed(text) {
  if (text === 'boom') throw new Error('model crashed');
  if (text === 'slow') return new Promise(() => {});
  const v = new Array(dim).fill(0);
  for (const [i, b] of Buffer.from(text).entries()) v[(i * 31 + b) % dim] += b;
  return v;
}
