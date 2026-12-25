# x402 resale connector image: @silkbroad/connector-x402-resale over HTTP on port 8403.
# Build from the repository root: docker build -f packages/x402-resale/image/Dockerfile .
# The paying wallet's key is mounted at run time (--wallet FILE); nothing secret is baked in.
FROM node:22-slim
WORKDIR /app
COPY packages/x402-resale/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY packages/x402-resale/index.mjs packages/x402-resale/catalog.mjs packages/x402-resale/mcp.mjs packages/x402-resale/pay.mjs packages/x402-resale/plain.mjs packages/x402-resale/usage.mjs LICENSE ./
USER node
EXPOSE 8403
ENTRYPOINT ["node", "index.mjs"]
