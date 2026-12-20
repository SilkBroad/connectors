# @silkbroad/connector-ollama

Sells one-prompt completions (`inference/ollama-v1`, meter `unit:token`) from a local Ollama daemon on loopback.
Replaces the node's built-in `serve --ollama-model`; offer details stay `{ execution: "ollama-loopback", model }`, so
existing buyers keep working.

```sh
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
  --connector-cmd "npx silkbroad-connector-ollama --model llama3.2:1b"
```

Options: `--model NAME:TAG` (an explicit local tag; cloud-backed tags are refused, and every request asks Ollama for
`NAME:TAG:local`), `--port` (default 11434, always on 127.0.0.1). Input `{ "prompt": "..." }` up to 512 bytes; replies
are capped at 4096 bytes and 128 tokens. On an offer metered `--per unit:token` a job bills prompt plus reply tokens.
