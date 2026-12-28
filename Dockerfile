# syntax=docker/dockerfile:1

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
    WX_BRIDGE_LOG_LEVEL=info
WORKDIR /app

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/package.json ./web/package.json
COPY --from=build /app/web/dist ./web/dist

RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/readyz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/dist/index.js"]
