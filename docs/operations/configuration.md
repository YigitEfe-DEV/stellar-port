# Configuration reference

Status: describes the code on branch `ws2/person-3` as of 2026-12-03. The
source of truth is `src/cli.ts`; update this file when a flag changes.

Port is configured only by command-line flags. The CLI reads no environment
variables and no configuration file. Port is read only: no flag enables
transaction submission.

## `stellar-port serve`

Serves the Horizon compatible API. `sf-port` is an alias of `stellar-port`.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--rpc <url>` | required | Stellar RPC endpoint. Every chain read goes through it. |
| `--port <number>` | `3000` | TCP port to listen on. Parsed with `parseInt`; not range-checked. |
| `--host <host>` | `127.0.0.1` | Bind address. Loopback by default; containers must pass `0.0.0.0`. |
| `--network <passphrase>` | none | Network passphrase. Checked against account key providers. Needed by `--account-keys-horizon`. Shown in `GET /`. |
| `--public-url <url>` | `http://<host>:<port>` | Base URL for every HAL link. Set it to the URL clients use (reverse proxy, TLS). The `Host` header is never used. |
| `--trustline-asset <CODE:ISSUER...>` | none | Assets whose trustline is looked up for every account. RPC cannot list trustlines. Repeatable / variadic. |
| `--incomplete-accounts <mode>` | `mark` | `mark`: answer with `port_completeness.balances = "incomplete"`. `error`: answer 501 `Incomplete Account Data`. Any other value aborts start-up. |
| `--account-keys-horizon <url>` | none | Temporary migration source: list account subentry keys from this Horizon. Values still come from RPC. Requires `--network`. See ADR-003. |
| `--account-keys-meta-index` | off | Index account subentry keys from RPC ledger metadata in a background loop (in memory; lost on restart). |
| `--meta-index-start <ledger>` | oldest ledger RPC retains | First ledger the metadata index ingests. Only with `--account-keys-meta-index`. |
| `--rpc-timeout <ms>` | `10000` | Timeout of one RPC call (0: none). |
| `--rpc-retries <n>` | `2` | Extra attempts for a read call that timed out or found the node unavailable (0..10). |
| `--no-metrics` | metrics on | Do not collect metrics and answer 404 at `GET /metrics`. |
| `--sse-heartbeat <s>` | `15` | Seconds between two `: keepalive` comment frames on each event stream, so idle proxies keep the stream open. Fractions allowed. `0` disables. |
| `--max-streams <n>` | `1000` | Event streams open at once in this process. Over the limit a stream request answers 503 (see below) before any RPC call. `0`: no limit. Plain (non-stream) requests are never limited. |
| `--shutdown-timeout <s>` | `10` | On SIGTERM/SIGINT, seconds to wait for in-flight requests before their connections are closed. See "Shutdown". |
| `--log-level <level>` | `info` | Lowest level of the JSON log lines on stderr: `debug`, `info`, `warn`, `error`. Any other value aborts start-up. |

### Event streams

Payment frames carry the same `_links` as the REST record (built from
`--public-url`), as Horizon stream events do.

Every `Accept: text/event-stream` response on `/payments` and
`/accounts/{id}/payments` carries `Content-Type: text/event-stream`,
`Cache-Control: no-cache`, `Connection: keep-alive` and
`X-Accel-Buffering: no` (nginx then does not buffer it even without
`proxy_buffering off`).

A stream request over `--max-streams` answers:

```
HTTP/1.1 503 Service Unavailable
Retry-After: 5
Content-Type: application/problem+json; charset=utf-8

{"type":"https://stellar.org/horizon-errors/service_unavailable","title":"Service Unavailable","status":503,
 "detail":"This Port instance serves its maximum number of event streams. Retry later.",
 "extras":{"reason":"stream_limit","max_streams":"1000"}}
```

During shutdown a stream request answers the same 503 with
`extras.reason = "shutting_down"` and `Connection: close`.
`service_unavailable` is Horizon's own 503 type; `extras.reason` is a Port
extension.

### Shutdown

On the first SIGTERM or SIGINT, Port:

1. stops accepting connections;
2. ends every open event stream (clients see a normal end of stream; an
   EventSource reconnects with `Last-Event-ID`);
3. lets in-flight requests finish and closes keep-alive connections as soon
   as they are idle;
4. after `--shutdown-timeout` destroys the remaining connections;
5. exits 0.

A second signal during the drain exits 1 at once. A signal that arrives
before the listen line (during the start-up RPC probe) is not handled and
ends Node with the default signal behaviour.

### Logs

stdout carries exactly one line, unchanged from earlier versions:
`the bridge listens on http://<host>:<port>`. Scripts that wait for it keep
working.

stderr carries JSON lines (`time`, `level`, `msg`, `service`, fields),
redacted for secrets (`src/observability/redact.ts`):

| `msg` | Level | When |
| --- | --- | --- |
| `listening` | info | After listen. Fields: `host`, `port`, `rpc_host` (host only; the RPC path and query are never logged), `network`, `metrics`, `sse_heartbeat_s`, `max_streams`, `shutdown_timeout_s`. |
| `refusing to start: ...` | error | The RPC node serves another network than `--network`. Exit code 1. |
| network warning text | warn | Start-up network check could not confirm the network. |
| `request failed` | error | A response with status >= 500. Fields: `method`, `route` (template, no ids), `status`, `type`, `error` (message, redacted). 4xx answers are not logged. |
| `payment stream failed` | warn | An open event stream ended with an error frame. |
| `meta index ingest failed` | error | One iteration of the `--account-keys-meta-index` loop failed. |
| `shutting down`, `drained` | info | Signal received; drain finished (`streams_closed`, `duration_ms`). |
| `shutdown timeout, open connections destroyed` | warn | Drain hit `--shutdown-timeout`. |
| `second signal, exiting without drain` | warn | Second signal during a drain. |

Before this change the network check and meta index errors were plain text
lines (`refusing to start: ...`, `warning: ...`, `meta index: ...`). Log
parsers that matched them must match the JSON `msg` field instead.

### Feature flags

The flags that change behaviour, not just wiring:

| Flag | Effect on responses | Risk |
| --- | --- | --- |
| `--incomplete-accounts error` | Accounts Port cannot fully explain return 501 instead of a marked document. | Clients that ignore `port_completeness` get a hard error instead of a possibly short balance list. Prefer `error` for financial clients. |
| `--account-keys-horizon` | Adds the `horizon-temporary` provider. | Depends on a Horizon that is being retired. |
| `--account-keys-meta-index` | Adds the `ledger-meta-index` provider and a polling loop against RPC. | Extra RPC load; index is in memory and restarts from `--meta-index-start` (or the retention edge). |

There is no submission flag, no CORS flag, no auth flag and no request rate
limit flag today (`--max-streams` only caps open event streams). Put those in front of Port (reverse proxy) if you need them.

## `stellar-port codemod <files...>`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--write` | off | Write the rewritten source back. Without it the result goes to stdout. A change count per file goes to stderr. |
| `--target <port\|rpc>` | `port` | `port`: rewrite Horizon client use to the Port client. `rpc`: rewrite the simplest cases to the SDK `rpc.Server` (Person 2's `migrateSource(source, { target })`; on branch `ws2/person-3` alone the option is not implemented yet and the port output is produced). Any other value aborts. |

Migration commands (`shadow`, `parity`, `scan`, `readiness`) are registered by
`src/migration/cli.ts`; that file registers none yet.

## Environment variables

| Variable | Read by | Meaning |
| --- | --- | --- |
| `NODE_OPTIONS` | Node.js | Standard Node flags. Example: `--network-family-autoselection-attempt-timeout=2000` (see deployment.md, "Slow networks"). |
| `NODE_ENV` | nothing in Port | Set to `production` in the image; Port does not read it. |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`, `PORT_PUBLIC_URL` | `docker-compose.yml` only | Substituted into the `serve` command line. Defaults: public testnet RPC, testnet passphrase, `http://127.0.0.1:3000`. |
| `HORIZON_URL`, `RPC_URL` | `scripts/capture-fixtures.mjs` only | Sources for fixture capture (developer tool). |

No variable holds a secret. Port needs no credentials. If your RPC provider
needs an API key in the URL, treat the whole `--rpc` value as a secret: it is
visible in the process list and in `docker inspect`.

## Ports

| Port | Process | Default bind |
| --- | --- | --- |
| 3000 | `stellar-port serve` | `127.0.0.1` (CLI), `0.0.0.0` in the image, published as `127.0.0.1:3000` by compose |
| 8080 | `scripts/serve-dashboard.mjs` | `127.0.0.1` (script), `0.0.0.0` in compose, published as `127.0.0.1:8080` |

## Dashboard server: `node scripts/serve-dashboard.mjs`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--host <addr>` | `127.0.0.1` | Bind address. |
| `--port <n>` | `8080` | Listen port. |
| `--root <dir>` | `dashboard/` next to the script | Static files. |
| `--data <dir>` | `<root>/data` | Directory of `*.json` reports listed at `GET /data/index.json`. |
| `--port-url <url>` | none | Port base URL. Enables `GET /live/capabilities` and `GET /live/metrics`, fetched server side (5 s timeout, 4 MB cap, no redirects). |

Hand-written examples live in `dashboard/samples/` and carry `"sample": true`;
start with `--data dashboard/samples` to see them. They are not results.

## Observability

`src/observability/` provides:

* `createPrometheusMetrics(options?)` implements `PortMetrics`.
  Options: `maxRoutes` (64), `maxMethods` (64), `bucketsSeconds`
  (5 ms to 30 s), `prefix` (`stellar_port`), `gauges` (values read at render
  time). Content type constant: `PROMETHEUS_CONTENT_TYPE`.
* `createLogger({ level, write, base })`: JSON lines on stderr, with secret
  redaction. `parseLogLevel(value)`.

The CLI serves `GET /metrics` (unless `--no-metrics`) with
`stellar_port_http_requests_total`, `stellar_port_http_request_duration_seconds`,
`stellar_port_upstream_requests_total`,
`stellar_port_upstream_request_duration_seconds`,
`stellar_port_metrics_label_overflow_total` and the gauge
`stellar_port_sse_open_streams` (event streams open in this process).

Library users: `createPortServer(client, { sse: { heartbeatMs, maxStreams }, logger })`;
`sseStreamsOf(server)` gives the open stream count;
`shutdownServer(server, timeoutMs)` and `exitOnSignals(server, options)`
implement the drain above.
