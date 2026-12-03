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

Re-verified on 2026-12-03 (branch `ws2/person-3`, `podman build --format docker`,
235 MB) against testnet RPC with `--sse-heartbeat 2`: `GET /` 200,
healthcheck `healthy`; an open `/payments?cursor=now` stream had
`x-accel-buffering: no` and `cache-control: no-cache`, received 6 live
payment frames with `_links` and 3 `: keepalive` comments in about 10 s;
`stellar_port_sse_open_streams 1`; `podman stop` took 0.31 s, exit code 0,
logs `shutting down` then `drained` with `streams_closed: 1`. Not measured:
a drain that has to wait for a slow in-flight request (covered by the
child-process test only).

Podman builds OCI images by default, and the OCI format drops `HEALTHCHECK`
("has no defined healthcheck"). Build with `podman build --format docker`
to keep it. Docker keeps it by default.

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

Port streams payments over one long HTTP response. It writes a
`: keepalive` comment every `--sse-heartbeat` seconds (default 15), so a
quiet account still produces bytes. Keep the heartbeat below the shortest
idle timeout on the path. If a stream is cut anyway, clients reconnect with
the last cursor (Horizon SDK behaviour), which is safe but noisy.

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

Port sends `X-Accel-Buffering: no` and `Cache-Control: no-cache` on event
streams, so nginx does not buffer them even without `proxy_buffering off`;
keep the setting anyway for proxies that ignore the header.

Other proxies, same intent:

* Caddy: `reverse_proxy` with `flush_interval -1`.
* HAProxy: `timeout tunnel 1h` (and `timeout server` large enough).
* AWS ALB: idle timeout defaults to 60 s; raise it (max 4000 s).
* Cloudflare: proxied HTTP responses time out after 100 s without bytes
  (plan dependent). The default 15 s heartbeat stays under it.

Each open stream holds one connection and polls RPC `getEvents` every 2 s.
`--max-streams` (default 1000 per process) caps them; over the cap a stream
request answers 503 with `Retry-After: 5`. Size proxy connection limits, RPC
quotas and `ulimit -n` for the number of streams you expect. These numbers
are not measured yet.

### Shutdown

On SIGTERM or SIGINT Port stops accepting connections, ends open event
streams, waits up to `--shutdown-timeout` seconds (default 10) for
in-flight requests, closes what is left and exits 0. Give the orchestrator a
longer kill timeout: `docker-compose.yml` sets `stop_grace_period: 15s`;
`docker stop` defaults to 10 s, so use `docker stop --time 15`. A rolling
restart costs one reconnect per open stream and no failed REST request
that finishes within the timeout.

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

Port serves `GET /metrics` (Prometheus text format) unless started with
`--no-metrics`. Scrape it from inside the network only: route labels are
bounded but the endpoint has no auth. Block `/metrics` at the public proxy.

## CI

`.github/workflows/ci.yml` builds the image on every push and pull request
(no push to a registry) and runs offline smoke checks: `--version`,
dashboard `--help`, and uid 1000. There is no publishing or signing step.
