# syntax=docker/dockerfile:1

# Stage 1: production dependencies only (tsx is a runtime dependency: the app runs TypeScript directly).
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

# Stage 2: runtime. No npm, no dev tooling, no tests; runs as the unprivileged `node` user.
FROM node:22-alpine
ENV NODE_ENV=production \
    DB_PATH=/data/agent.db \
    LOCK_PATH=/tmp/agent.lock
WORKDIR /app
# /data is created owned by `node` so a fresh named volume mounted there is writable.
RUN mkdir /data && chown node:node /data
COPY --from=deps /app/node_modules ./node_modules
COPY package.json registry.json ./
COPY src ./src
USER node
# Run node directly: under `npm start`, npm is PID 1 and swallows SIGTERM, so the graceful shutdown never runs.
CMD ["node", "--import", "tsx", "src/main.ts"]
