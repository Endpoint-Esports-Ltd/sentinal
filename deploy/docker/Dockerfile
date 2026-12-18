# syntax=docker/dockerfile:1.7
#
# Sentinal knowledge server image (Phase 7 of the distributed knowledge
# server master plan). Build from the repository root:
#
#   docker build -f deploy/docker/Dockerfile --build-arg VERSION=1.2.3 \
#     -t sentinal-knowledge:1.2.3 .
#
# The image holds the compiled `sentinal` binary, the self-contained
# @huggingface/transformers v3 bundle with its onnxruntime binding (Phase 9
# recipe: Bun.build bundle with a throwing `sharp` stub, provisioned into
# deps/hf3 at build time) and the baked default model (Xenova/gte-small q8).
# Nothing is downloaded at runtime: the model loads offline from
# $SENTINAL_HOME/models. Build context filtering: Dockerfile.dockerignore.

# ---------------------------------------------------------------- build ---
FROM oven/bun:1.3.10 AS build
WORKDIR /src

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

COPY . .

ARG VERSION=0.0.0-dev
ARG TRANSFORMERS_V3_VERSION=3.8.1
ARG TARGETARCH

# 1. The CLI binary, compiled exactly like `bun run build:cli`.
RUN bun scripts/build-opencode.mjs "$VERSION" \
 && bun scripts/embed-assets.mjs \
 && bun build --compile src/cli/index.ts --outfile /out/bin/sentinal \
      --external @xenova/transformers --external @huggingface/transformers \
      --external sqlite-vec \
      --define __SENTINAL_VERSION__="'$VERSION'" \
 && /out/bin/sentinal --version

# 2. deps/hf3: the Phase 9 v3 recipe itself (install, bundle with the sharp
#    stub, copy onnxruntime's bin tree, import smoke). Fails unless the
#    installed version is the pin.
RUN bun -e ' \
  import { provisionTransformersV3 } from "./src/memory/setup-v3.ts"; \
  const version = process.env.TRANSFORMERS_V3_VERSION; \
  const r = await provisionTransformersV3({ depsDir: "/out/deps", version, force: true }); \
  console.log(r.report.join("\n")); \
  const pkg = await Bun.file("/out/deps/hf3/node_modules/@huggingface/transformers/package.json").json(); \
  if (!r.ok || pkg.version !== version) { console.error(`v3 ${pkg.version} != ${version}`); process.exit(1); }'

# 3. Bake the default model (D4: the registry default and its dtype) by
#    warming the server embedder once against a download cache.
RUN bun -e ' \
  import { createServerEmbedder } from "./src/knowledge/server/embed/provider.ts"; \
  const e = createServerEmbedder({ cacheDir: "/out/models" }); \
  await e.warmup(); \
  console.log("baked", e.modelKey); \
  await e.close();'

# 4. Assemble /opt/sentinal with only this platform's onnxruntime libraries.
RUN set -eu; \
  case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
    amd64) ORT_ARCH=x64 ;; \
    arm64) ORT_ARCH=arm64 ;; \
    *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  mkdir -p /out/opt/sentinal/deps/hf3/bin/napi-v3/linux; \
  cp -r /out/deps/hf3/bundle /out/opt/sentinal/deps/hf3/bundle; \
  cp -r "/out/deps/hf3/bin/napi-v3/linux/${ORT_ARCH}" \
        "/out/opt/sentinal/deps/hf3/bin/napi-v3/linux/${ORT_ARCH}"; \
  cp -r /out/models /out/opt/sentinal/models; \
  du -sh /out/opt/sentinal/*

# -------------------------------------------------------------- runtime ---
FROM debian:trixie-slim AS runtime

ARG VERSION=0.0.0-dev
ARG TARGETARCH
LABEL org.opencontainers.image.title="sentinal-knowledge" \
      org.opencontainers.image.description="Sentinal knowledge server (memory, specs, notifications) with a baked embedding model" \
      org.opencontainers.image.source="https://github.com/Endpoint-Esports-Ltd/sentinal" \
      org.opencontainers.image.version="${VERSION}" \
      io.sentinal.target-arch="${TARGETARCH}"

# ca-certificates: OIDC discovery / JWKS / introspection over TLS.
# curl: the healthcheck.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --home-dir /var/lib/sentinal \
      --create-home --shell /usr/sbin/nologin sentinal \
 && install -d -o 10001 -g 10001 -m 0700 /var/lib/sentinal/secrets

COPY --from=build /out/bin/sentinal /usr/local/bin/sentinal
COPY --from=build /out/opt/sentinal /opt/sentinal
COPY deploy/docker/apply-namespaces.sh /usr/local/bin/sentinal-apply-namespaces
RUN chmod 0755 /usr/local/bin/sentinal-apply-namespaces

# /opt/sentinal is root-owned and read-only for the server: the model loads
# from /opt/sentinal/models, transformers v3 from /opt/sentinal/deps/hf3/bundle.
ENV SENTINAL_HOME=/opt/sentinal \
    SENTINAL_KNOWLEDGE_SERVER_MODEL_CACHE=/opt/sentinal/models \
    SENTINAL_KNOWLEDGE_SERVER_MODEL_OFFLINE=true \
    SENTINAL_KNOWLEDGE_SERVER_BIND=0.0.0.0 \
    SENTINAL_KNOWLEDGE_SERVER_PORT=7433

USER 10001:10001
WORKDIR /var/lib/sentinal
EXPOSE 7433

HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${SENTINAL_KNOWLEDGE_SERVER_PORT}/healthz" >/dev/null || exit 1

ENTRYPOINT ["sentinal", "knowledge-server"]
CMD ["serve"]
