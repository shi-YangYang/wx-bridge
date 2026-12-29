FROM node:24-bookworm-slim AS build
WORKDIR /app

ARG NPM_REGISTRY=https://registry.npmjs.org/

COPY package.json package-lock.json ./
COPY cli/package.json cli/package.json
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm config set registry "$NPM_REGISTRY" && npm ci --no-audit --no-fund

COPY server/tsconfig.json server/tsconfig.json
COPY server/src server/src
COPY web/index.html web/index.html
COPY web/tsconfig.json web/tsconfig.json
COPY web/vite.config.ts web/vite.config.ts
COPY web/public web/public
COPY web/src web/src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    WX_BRIDGE_HOST=0.0.0.0 \
    WX_BRIDGE_PORT=8787 \
    WX_BRIDGE_DATA_DIR=/data \
    WX_BRIDGE_LOG_LEVEL=info \
    WX_BRIDGE_LOCAL_WX_BIN=/app/native-core/wx \
    WX_BRIDGE_LOCAL_AGENT_URL=http://127.0.0.1:18990 \
    WX_BRIDGE_LOCAL_AGENT_TOKEN_FILE=/data/native-agent.token \
    WX_BRIDGE_LOCAL_NATIVE_WORKER_SCRIPT=/app/server/native-worker/worker.py \
    WX_BRIDGE_LOCAL_NATIVE_ACCOUNT=wxbridge \
    WX_BRIDGE_LOCAL_NATIVE_CURSOR_FILE=/data/local-native/wxbridge.cursor \
    WX_BRIDGE_LOCAL_PYTHON=python3 \
    WX_BRIDGE_CLI_ENTRY=/app/cli/bin/wx-bridge.mjs
WORKDIR /app

RUN if [ -f /etc/apt/sources.list.d/debian.sources ]; then sed -i 's|http://deb.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g; s|http://security.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources; fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/package.json ./web/package.json
COPY --from=build /app/web/dist ./web/dist
COPY cli ./cli
COPY server/native-worker ./server/native-worker
COPY native-core/target/release/wx ./native-core/wx
COPY docker-entrypoint.sh ./docker-entrypoint.sh

RUN chmod 755 /app/docker-entrypoint.sh /app/native-core/wx \
    && chmod -R a+rX /app/server/native-worker \
    && mkdir -p /data/native-core \
    && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/readyz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["/app/docker-entrypoint.sh"]
