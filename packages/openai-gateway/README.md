# @silkbroad/openai-gateway

An OpenAI-compatible API on `127.0.0.1` for tools that only speak OpenAI (SDKs, editors, agent frameworks). It holds
no keys or money: it runs a SilkBroad buyer MCP server (`silkbroad mcp ...`) as a child and turns each request into an
MCP tool call, so every node buyer option (`--pay`, `--pass`, `--review-with`, `--escrow-reviewer`, spend caps,
reports and trust lists) works unchanged.

```sh
npx silkbroad-openai-gateway --bind 127.0.0.1:8402 -- \
  silkbroad mcp --node http://127.0.0.1:8400 --key buyer.key --peer=SELLER_KEY@http://127.0.0.1:8401 --cap 50
# then: OPENAI_BASE_URL=http://127.0.0.1:8402/v1 OPENAI_API_KEY=unused your-tool
```

| OpenAI | MCP tool |
| --- | --- |
| `GET /v1/models`, `GET /v1/models/{id}` | `list_offers` |
| `POST /v1/chat/completions`, `POST /v1/completions` | `buy_inference` (+ `get_receipt` for `usage`) |

Messages are flattened into one prompt. `stop` cuts the returned text only (the signed output stays whole).
`max_price` (send it via `extra_body`) caps one request. `stream: true` sends the verified output once the seller's
receipt is checked, never unconfirmed text. Tools, function calling, logprobs, JSON `response_format`, `n > 1`,
`echo` and `suffix` get a 400 before anything is bought. Each response carries `silkbroad` with the seller, charge,
receipt hash, settlement and any review, `escrowVerdict` or `escrowRefund`.
