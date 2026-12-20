// SPDX-License-Identifier: Apache-2.0
// Downloads the files transformers.js needs for Xenova/bge-small-en-v1.5 (q8) into DIR/Xenova/bge-small-en-v1.5,
// and prints each file's size and SHA-256 in the build log.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const REPO = 'Xenova/bge-small-en-v1.5';
export const REVISION = process.env.MODEL_REVISION ?? 'main';
const FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/model_quantized.onnx'];

const dir = process.argv[2] ?? '/models';
for (const file of FILES) {
  const url = `https://huggingface.co/${REPO}/resolve/${REVISION}/${file}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const path = join(dir, REPO, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  console.log(file, bytes.length, createHash('sha256').update(bytes).digest('hex'));
}
