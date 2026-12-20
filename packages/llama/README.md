# @silkbroad/connector-llama

Sells one-prompt completions (`inference/llama-local-v1`, meter `unit:token`) from a trusted local llama.cpp server
on loopback. Replaces the node's built-in `serve --llama-model`; offer details stay
`{ execution: "llama-cpp-loopback", model }`, so existing buyers keep working.

```sh
llama-server -m qwen2.5-0.5b.gguf --alias qwen2.5-0.5b --host 127.0.0.1 --port 8080
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
  --connector-cmd "npx silkbroad-connector-llama --model qwen2.5-0.5b --port 8080"
```

Options: `--model ALIAS` (the server's `--alias`, lowercase), `--port PORT` (always on 127.0.0.1). Input
`{ "prompt": "..." }` up to 512 bytes; replies are capped at 4096 bytes and 32 tokens. On an offer metered
`--per unit:token` a job bills prompt plus reply tokens when the server reports usage.
