# Embeddings seller connector image: @silkbroad/connector-embeddings over HTTP, with transformers.js and the
# quantized bge-small-en-v1.5 (MIT) baked in, so the seller host never downloads a model.
# Build from the repository root: docker build -f packages/embeddings/image/Dockerfile .
# Dependencies are prebuilt binaries, so npm installs once on the build machine for the target CPU (no emulation).
FROM --platform=$BUILDPLATFORM node:22-slim AS deps
ARG TARGETARCH
WORKDIR /app
COPY packages/embeddings/image/package.json packages/embeddings/image/package-lock.json ./
COPY packages/embeddings/image/fetch-model.mjs ./
RUN CPU=$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64) \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --os=linux --cpu=$CPU \
 && cd node_modules/onnxruntime-node/bin/napi-v3 \
 && find . -mindepth 2 -maxdepth 2 ! -path ./linux/$CPU -exec rm -rf {} + \
 && rm -f linux/$CPU/libonnxruntime_providers_cuda.so linux/$CPU/libonnxruntime_providers_tensorrt.so \
 && cd /app && node fetch-model.mjs /models && npm cache clean --force

FROM node:22-slim
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /models /models
COPY packages/embeddings/index.mjs packages/embeddings/package.json LICENSE ./
ENV HF_HUB_OFFLINE=1
USER node
EXPOSE 8402
ENTRYPOINT ["node", "index.mjs", "--model-dir", "/models"]
CMD ["--http", "8402", "--host", "0.0.0.0"]
