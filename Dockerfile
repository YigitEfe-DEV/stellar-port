# syntax=docker/dockerfile:1
# Stellar Port: Horizon compatible REST/SSE bridge over Stellar RPC.
# Read only. No secrets are baked into the image; configuration is CLI flags.


# ---- build: install all deps, compile TypeScript, drop dev deps ----
FROM node:26.13.1-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# ---- runtime: compiled output and production deps only, non-root ----
FROM node:26.13.1-alpine3.24 AS runtime
ENV NODE_ENV=production
# tini as PID 1 forwards SIGTERM to Node (Node as PID 1 would ignore it).
# Port then drains for up to --shutdown-timeout (default 10 s) and exits 0;
# keep `docker stop --time` / stop_grace_period above that value.
RUN apk add --no-cache tini
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# Migration dashboard (static files + zero-dependency server), optional second process.
COPY --chown=node:node dashboard ./dashboard
COPY --chown=node:node scripts/serve-dashboard.mjs ./scripts/serve-dashboard.mjs
# The official image ships an unprivileged `node` user (uid 1000).
USER node
EXPOSE 3000
# GET / calls RPC getHealth, so the check fails when the upstream RPC is down.
# It assumes `--port 3000`; override the healthcheck if you change the port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--", "node", "dist/cli.js"]
# `--rpc` is required and has no default; pass it in `docker run ... serve --rpc <url>`.
CMD ["serve", "--host", "0.0.0.0", "--port", "3000"]
