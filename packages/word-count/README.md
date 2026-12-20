# @silkbroad/connector-word-count

Counts the words in a text (`text/word-count-v1`, meter `unit:word`). The smallest complete connector: use it as a
template. It speaks the JSON-lines child-process protocol from SilkBroad/spec `spec/connectors.md`.

```sh
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
  --connector-cmd "npx silkbroad-connector-word-count"
```

Input `{ "text": "..." }` (1 to 2048 bytes), output `{"words":N}`.
