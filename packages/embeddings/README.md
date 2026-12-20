# @silkbroad/connector-embeddings

Sells text embeddings (`embeddings/bge-small-v1`) from [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5)
(MIT), run in-process on the seller's CPU through transformers.js. No upstream API, so no resale terms apply.

```sh
npm i @silkbroad/connector-embeddings @huggingface/transformers
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 2 \
  --connector-cmd "npx silkbroad-connector-embeddings"
```

`--offer 2` is $0.002 per call. Input `{ "text": "..." }`, 1-8192 UTF-8 bytes. Output, one per call:
`{ "model": "bge-small-en-v1.5", "dim": 384, "embedding": [ ... ] }`, CLS pooled, L2-normalized, rounded to 6
decimals (under 8 KB, stated as `maxOutputBytes` in the offer). Same text, same vector, so buyers can spot-check.

The model (quantized ONNX, about 35 MB) downloads from Hugging Face on the first job. Offline hosts pass
`--model-dir DIR` holding `Xenova/bge-small-en-v1.5`. `--embedder PATH` swaps in any ES module that exports
`embed(text)` returning a number array, plus optional `model` and `dim`.

## HTTP and the container image

`--http PORT [--host HOST]` serves the spec's HTTP transport instead of stdin/stdout, for a connector in its own
container: `silkbroad x402 --offer 2 --connector-url http://127.0.0.1:PORT ...` (or `serve`) sits beside it.

`ghcr.io/silkbroad/connector-embeddings` (amd64, arm64; built by `.github/workflows/image-embeddings.yml` from
`image/Dockerfile`) has transformers.js and the quantized model baked in and listens on port 8402 with no network
access needed. Each build checks one real embedding on both platforms before it is pushed.
