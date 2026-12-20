# SilkBroad connectors

Services that plug into a SilkBroad seller node. The node keeps keys, listings, jobs, payments and limits; a
connector does the work behind an offer and talks to the node over the language-neutral connector protocol
(SilkBroad/spec `spec/connectors.md`: a child process speaking JSON lines, or an HTTP endpoint).

## Layout

- `packages/<name>/`: one npm package per connector, `@silkbroad/connector-<name>`, with its own `test.mjs`.
- `test/spec/connector.mjs`: the spec's transcript checker, vendored. Every package test checks its transcripts with it.

| Package | Service |
| --- | --- |
| [word-count](packages/word-count/) | `text/word-count-v1`, the template to copy |
| [openai-upstream](packages/openai-upstream/) | `inference/prompt-v1` from any OpenAI-compatible chat API |
| [ollama](packages/ollama/) | `inference/ollama-v1` from a local Ollama daemon |
| [embeddings](packages/embeddings/) | `embeddings/bge-small-v1`: text embeddings from bge-small-en-v1.5 run in-process |
| [x402-resale](packages/x402-resale/) | `x402/call-N-v1`: every x402 endpoint in the public discovery lists, resold through a price ladder |
| [llama](packages/llama/) | `inference/llama-local-v1` from a local llama.cpp server |
| [openai-gateway](packages/openai-gateway/) | buyer side: OpenAI-compatible API over `silkbroad mcp` |

## Develop

```sh
npm test
```

Node 22 or newer. Packages have no dependencies unless they need one. License: Apache-2.0.
