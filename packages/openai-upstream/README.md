# @silkbroad/connector-openai-upstream

Sells one-prompt chat completions (`inference/prompt-v1`, meter `unit:token`) from any OpenAI-compatible chat API:
OpenAI, OpenRouter, Anthropic's OpenAI-compatible endpoint, a local vLLM. How a seller sources supply is its own
business; the offer only names the model.

```sh
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 40 \
  --connector-cmd "npx silkbroad-connector-openai-upstream --url https://api.anthropic.com/v1 --model claude-haiku-5-5 --key-file upstream.key"
```

Options: `--url` (HTTPS, or HTTP on loopback), `--model`, `--key-file` (one API key; never logged or echoed),
`--max-prompt-bytes` (default 512), `--max-output-bytes` (default 4096; the upstream `max_tokens` is this / 32).
Input `{ "prompt": "..." }`. Each run reports the upstream token usage as an `upstream-usage` event, and on an offer
metered `--per unit:token` bills prompt plus completion tokens.

Price from cost: `--cost IN,OUT` (upstream atoms per million input and output tokens) with `--margin PCT` adds the
upstream cost of each job (`costAtoms`) to its `upstream-usage` event. `--print-offer` prints the per-job price that
covers the worst-case job plus the margin, without calling the upstream:

```sh
silkbroad serve ... --offer "$(npx silkbroad-connector-openai-upstream --print-offer --cost 100000,400000 --margin 20)" \
  --connector-cmd "npx silkbroad-connector-openai-upstream --url ... --model ... --key-file upstream.key --cost 100000,400000 --margin 20"
```
