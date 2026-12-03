# Configuration reference

Status: describes the code on branch `ws/person-3` as of 2026-12-03
(`src/cli.ts` unchanged from `main`). The source of truth is `src/cli.ts`;
update this file when a flag changes.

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

### Feature flags

The flags that change behaviour, not just wiring:

| Flag | Effect on responses | Risk |
| --- | --- | --- |
| `--incomplete-accounts error` | Accounts Port cannot fully explain return 501 instead of a marked document. | Clients that ignore `port_completeness` get a hard error instead of a possibly short balance list. Prefer `error` for financial clients. |
| `--account-keys-horizon` | Adds the `horizon-temporary` provider. | Depends on a Horizon that is being retired. |
| `--account-keys-meta-index` | Adds the `ledger-meta-index` provider and a polling loop against RPC. | Extra RPC load; index is in memory and restarts from `--meta-index-start` (or the retention edge). |

There is no submission flag, no CORS flag, no auth flag and no rate limit flag
today. Put those in front of Port (reverse proxy) if you need them.

## `stellar-port codemod <files...>`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--write` | off | Write the rewritten source back. Without it the result goes to stdout. A change count per file goes to stderr. |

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

## Observability (library, not yet wired)

`src/observability/` provides:

* `createPrometheusMetrics(options?)` implements `PortMetrics`.
  Options: `maxRoutes` (64), `maxMethods` (64), `bucketsSeconds`
  (5 ms to 30 s), `prefix` (`stellar_port`). Content type constant:
  `PROMETHEUS_CONTENT_TYPE`.
* `createLogger({ level, write, base })`: JSON lines on stderr, with secret
  redaction. `parseLogLevel(value)` for a future `--log-level` flag.

Neither is reachable from the CLI yet. `GET /metrics` and
`GET /port/capabilities` return 404 until the runtime wires them
(see `docs/status/person-3.md`).
