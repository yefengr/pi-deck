# syntax=docker/dockerfile:1
# 从仓库根构建：docker build -f relay/Dockerfile .
FROM node:24.22.3-alpine AS manifests

RUN corepack enable
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/protocol/package.json ./packages/protocol/package.json
COPY relay/package.json ./relay/package.json

FROM manifests AS production-deps
RUN pnpm --filter @pi-deck/relay... install --prod --frozen-lockfile

FROM manifests AS builder
RUN pnpm --filter @pi-deck/relay... install --frozen-lockfile

COPY packages/protocol/ ./packages/protocol/
COPY relay/ ./relay/
RUN pnpm --filter @pi-deck/relay... build

FROM node:24.22.3-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PI_DECK_RELAY_HOST=0.0.0.0 \
    PI_DECK_RELAY_PORT=3000
# 保持 workspace 链接到协议包的相对路径；最终层只带运行依赖和 build 输出。
COPY --from=production-deps /build/node_modules/ ./node_modules/
COPY --from=production-deps /build/relay/ ./relay/
COPY --from=production-deps /build/packages/protocol/ ./packages/protocol/
COPY --from=builder /build/relay/dist/ ./relay/dist/
COPY --from=builder /build/packages/protocol/dist/ ./packages/protocol/dist/
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 \
  CMD node -e 'fetch(`http://127.0.0.1:${process.env.PI_DECK_RELAY_PORT}/health`, {signal: AbortSignal.timeout(3000)}).then(r => { if (!r.ok) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })'
CMD ["node", "relay/dist/main.js"]
