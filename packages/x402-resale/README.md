# @silkbroad/connector-x402-resale

Resells the whole public x402 market on SilkBroad, with nobody picking endpoints by hand. It reads every x402
discovery list it is given (by default the Coinbase CDP Bazaar and PayAI's), keeps each endpoint that takes USDC on
Base mainnet under the `exact` scheme within the price ladder, refreshes that catalog every 6 hours, and sells any
entry through a ladder of fixed-price SilkBroad offers:

- `x402/call-N-v1` sells every catalog endpoint whose price is N credits (1 credit = $0.001):
  `N = ceil(upstream price in USDC atoms / 1000) + margin` (`--margin`, default 1 credit, covers settlement gas).
- Input: `{ "resource": "<catalog id>", "input": { ... } }`. `input` is the upstream's JSON body (POST) or its query
  parameters (GET). Output: the upstream's answer, at most 64 KiB.
- The wrong tier for a resource is refused before payment, with the right service named:
  `this resource costs 3 credits: buy x402/call-3-v1`.
- The seller's wallet pays the upstream per call, never more than the price the catalog was built from, and only
  after the buyer's payment has settled (run the node with `--pay-settle-first`). A failed call fails the job, and
  the node refunds the buyer.

Where the method is unknown, the connector tries POST and then GET, unpaid, and pays the one that answers 402.
Hosts that are IP addresses, single labels or local/cluster names are never in the catalog; `--deny a.com,b.org`
drops more (and their subdomains).

## Plain x402 URLs

With `--x402-url https://host/path --x402-facilitator URL --x402-journal FILE`, every catalog entry can also be bought at
`https://host/path/<catalog id>` by any x402 client (v1 or v2, `exact`, Base USDC), at the same price. GET with query
parameters or POST with a JSON body both work; the connector calls the upstream with its own method and returns its
answer as is.

- The upstream is asked for its price, unpaid, before the buyer is charged. Then the buyer's payment is settled
  through the facilitator, and only then is the upstream paid.
- The catalog price is for a request about the size of the example. When a POST comes with a body and no payment, the
  upstream is asked for the price of that very request, so a long prompt gets a 402 with its own price (the upstream's,
  rounded up to whole credits, plus the margin) instead of being refused later. Over `--max-credits` the answer is a 400
  that names the price. A payment is good for the amount it is signed for, whatever was quoted before.
- If the call fails after the buyer was charged, the buyer is refunded on chain within about 10 minutes. The exception is
  an upstream that took our payment: then there is no refund, as when buying from it directly.
- With `"stream": true` in the JSON body, server-sent events from the upstream are passed on as they arrive (up to 280
  seconds and 8 MiB). An upstream that answers with a whole chat completion instead is turned into an event stream, so
  OpenAI-style clients work with both. A stream that breaks off, or a buyer who hangs up, follows the refund rule above.
- Keep the journal on a volume that survives restarts, and run one instance per journal: it holds the refunds still due.
- The 402 carries no Bazaar discovery extension, and one a buyer adds is dropped before the facilitator sees the payment, so
  a sale never lists a resold API a second time in a facilitator's directory.

## Usage totals

With `--usage-key BASE64_SPKI`, the connector counts per day what its public endpoints are used for (MCP connections and
searches, catalog reads, price checks and payments on the plain URLs, jobs from the node) and by what kind of client. It
keeps totals only, in memory: no IP addresses, search words or payers. `GET /usage.json` answers them encrypted to that
RSA key (format in `usage.mjs`).

## Run

```sh
silkbroad-connector-x402-resale --wallet seller.evmkey --http 8403 --cache /data/catalog.json \
  --public-url https://node.example/x402 [--margin 1] [--max-credits 50] [--deny host,...] [--source URL]...
curl -s http://127.0.0.1:8403/offers.json > offers.json      # [{ "url": ".../tier/N", "offer": N }]
silkbroad serve ... --offer 2 --connector-url ... --connector-offers offers.json --pay-settle-first ...
```

HTTP connector transport only (SilkBroad/spec `spec/connectors.md`), one connector per price:
`GET /tier/N/describe`, `POST /tier/N/validate`, `POST /tier/N/run`. Also `GET /catalog.json` (the public catalog:
id, service, price, method, description, example input and `buyers`, the wallets that paid the original API in the last 30
days, with their `calls`, where its discovery list reports them, and `seller`, a hash that is the same for every API of one
upstream host; most demanded first; not the upstream URL), `GET /offers.json` and `GET /health`.

`ghcr.io/silkbroad/connector-x402-resale` (amd64, arm64; `.github/workflows/image-x402-resale.yml`) runs it on
port 8403; mount the wallet key and pass `--wallet`.
