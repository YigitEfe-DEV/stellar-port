# Deployment

Port is pre-alpha. Do not put it in front of real funds. These notes cover
what was built and checked on 2026-12-03; anything marked "not verified" was
not run.

## Container image

`Dockerfile` is a two-stage build on `node:22.23.5-alpine3.24`:

1. `build`: `npm ci`, `npm run build`, `npm prune --omit=dev`.
2. `runtime`: `dist/`, production `node_modules`, the dashboard and
   `scripts/serve-dashboard.mjs`. Runs as the unprivileged `node` user
   (uid 1000) under `tini`, so `docker stop` ends it at once.

```bash
docker build -t stellar-port:local .
docker run --rm -p 127.0.0.1:3000:3000 stellar-port:local \
  serve --rpc https://soroban-testnet.stellar.org \
        --network "Test SDF Network ; September 2015" \
        --host 0.0.0.0 --port 3000 \
        --public-url http://127.0.0.1:3000
```

`--rpc` has no default, so the image's default command only sets host and
port; give the full `serve ...` line as above.

The `HEALTHCHECK` sends `GET /` to `127.0.0.1:3000`. `GET /` calls RPC
`getHealth`, so the container turns unhealthy when the upstream RPC is
unreachable, not only when Port is down. If you change `--port`, override the
healthcheck.

Verified on 2026-12-03 with Podman 6.1.3 (Docker was not installed on the
build machine): image 234 MB; with `--read-only --cap-drop ALL`,
`GET /` 200 and healthcheck healthy against testnet RPC; stop in 0.3 s.

## Compose

`docker-compose.yml` runs two services from one image:

| Service | Published | Purpose |
| --- | --- | --- |
| `port` | `127.0.0.1:3000` | `serve` against `${STELLAR_RPC_URL}` (default public testnet) with `--public-url ${PORT_PUBLIC_URL}` |
| `dashboard` | `127.0.0.1:8080` | Dashboard; reads reports from `./dashboard/data` (read-only mount), live status from `http://port:3000` |

```bash
docker compose up --build
PORT_PUBLIC_URL=https://port.example.com docker compose up -d
```

Both services run read-only, with no Linux capabilities and
`no-new-privileges`. No PostgreSQL service: the runtime has no database yet.

Not verified: `docker compose` itself (no compose provider was installed).
The same two containers were started by hand with `podman run` on a shared
network; the dashboard reached Port at `http://port:3000`.

## Reverse proxy

Put TLS, auth, CORS and rate limits in the proxy; Port has none of them.
Set `--public-url` to the external URL so HAL links point at the proxy.

### SSE (`Accept: text/event-stream` on payment routes)

Port streams payments over one long HTTP response. Port sends **no
heartbeat** today: a quiet account produces no bytes for long periods, so any
idle timeout on the path closes the stream. Clients then reconnect with the
last cursor (Horizon SDK behaviour), which is safe but noisy.

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    # SSE: no buffering, long reads.
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
    gzip off;
}
```

Port does not send `X-Accel-Buffering: no`, so `proxy_buffering off` must be
set in nginx.

Other proxies, same intent:

* Caddy: `reverse_proxy` with `flush_interval -1`.
* HAProxy: `timeout tunnel 1h` (and `timeout server` large enough).
* AWS ALB: idle timeout defaults to 60 s; raise it (max 4000 s).
* Cloudflare: proxied HTTP responses time out after 100 s without bytes
  (plan dependent). Without a heartbeat, quiet streams will be cut.

Each open stream holds one connection and polls RPC `getEvents` every 2 s.
Size proxy connection limits and RPC quotas for the number of streams you
expect. These numbers are not measured yet.

### Shutdown

Port has no graceful drain. On SIGTERM it exits and open SSE streams drop;
clients must reconnect. Rolling restarts are safe for REST and cause one
reconnect per stream.

## Slow networks

Node 20+ tries IPv6 and IPv4 in parallel with a 250 ms attempt timeout. On
links where TLS endpoints answer slower than that, every connect fails with
`ETIMEDOUT` and Port answers 500 on `GET /`. Seen on the build machine on
2026-12-03 (curl worked, Node did not). Fix:

```bash
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000
```

Compose passes `NODE_OPTIONS` through.

## Metrics endpoint

`src/observability` has a Prometheus registry, but Port does not serve
`GET /metrics` yet. When it does, scrape it from inside the network only:
route labels are bounded but the endpoint has no auth.

## CI

`.github/workflows/ci.yml` builds the image on every push and pull request
(no push to a registry) and runs offline smoke checks: `--version`,
dashboard `--help`, and uid 1000. There is no publishing or signing step.
