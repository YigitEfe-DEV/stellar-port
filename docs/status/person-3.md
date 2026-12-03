# Person 3 — Operations status

**Source:** no Person 3 roadmap file was available. This backlog is derived
from roadmap 1 (section 1 "Kişi 3", section 5 handoff column). Replace it when
the real roadmap is added.

| Item | Status | Evidence / gap |
| --- | --- | --- |
| CI: Node 20/22 build and test | done | `.github/workflows/ci.yml` |
| CI: typecheck step, production `npm audit --audit-level=high` job, Docker build job (no push, offline smoke: `--version`, dashboard `--help`, uid 1000), `permissions: contents: read` | partial | `.github/workflows/ci.yml`; locally 2026-12-03: `npm audit --omit=dev --audit-level=high` 0 vulnerabilities, smoke commands pass under Podman. Not yet run on GitHub Actions |
| Dependabot: npm, github-actions, docker base image | done | `.github/dependabot.yml` (weekly) |
| CI: Node 20 actions deprecation warning | done | `actions/checkout@v6`, `actions/setup-node@v6` (both `runs.using: node24`) |
| Observability: Prometheus metrics implementing `PortMetrics` | done | `src/observability/metrics.ts` (`createPrometheusMetrics`, text format 0.0.4, route/method caps with `other` overflow, never throws), `src/observability/logger.ts` + `redact.ts` (JSON logger, secret redaction); tests `test/observability-metrics.test.ts`, `test/observability-logger.test.ts`. Wired 2026-12-03: CLI passes `createPrometheusMetrics()` (`--no-metrics` to disable); live testnet `GET /metrics` showed request counters by route template and upstream counters by RPC method |
| Docker image and compose (Port + optional PostgreSQL) | partial | `Dockerfile` (multi-stage, `node:22.23.5-alpine3.24`, prod deps only, non-root `node`, tini, `HEALTHCHECK` on `GET /`), `.dockerignore`, `docker-compose.yml`. 2026-12-03: built with Podman 6.1.3 (Docker not installed), 234 MB; ran against testnet RPC with `--read-only --cap-drop ALL`: `GET /` 200, `/payments?limit=1&order=desc` 200, healthcheck healthy, stop in 0.3 s. Compose not run (no compose provider installed); its two services were reproduced with `podman run` on a shared network: dashboard proxied `http://port:3000` (404 until `/metrics` exists). No PostgreSQL: runtime has no DB yet |
| Migration dashboard (renders parity / scan / readiness / capabilities) | partial | `dashboard/` (no framework, no CDN, CSP `self`), `scripts/serve-dashboard.mjs` (127.0.0.1 default, traversal and symlink safe, fixed live proxy for `/port/capabilities` and `/metrics`); tests `test/dashboard-lib.test.ts`, `test/serve-dashboard.test.ts`. 2026-12-03 browser check (built-in browser): samples render with SAMPLE banner, financial mismatches first, unknown separate; dark + 375 px mobile no horizontal scroll; live metrics rendered from a local stub. Only hand-written data is `dashboard/samples/*.sample.json` (`"sample": true`). 2026-12-03 (ws2): optional Person 2 fields rendered when present and tolerated when absent: `ParityReport.cases` table, `truncatedMismatches`/`truncatedCases` notes, consistency warnings, `ScanFinding.column` (`file:line:col`); open-stream gauge card. Tests `test/dashboard-lib.test.ts`; built-in browser text check of the samples showed the cases table and columns. `ScanFinding.matrix` not rendered yet |
| Control plane (config reference, feature flags) | partial | `docs/operations/configuration.md`: every `serve`/`codemod` flag from `src/cli.ts` (incl. `--sse-heartbeat`, `--max-streams`, `--shutdown-timeout`, `--log-level`, `--rpc-timeout`, `--rpc-retries`, `--no-metrics`), stream 503 problem, shutdown sequence, log line catalogue, env, ports, dashboard server flags. No runtime config file or env config |
| SSE operations (W09 co-owned): heartbeat, proxy headers, stream limit, open-stream gauge | done | `src/sse.ts` (`SseStreams`, `SSE_HEADERS`, `sseStreamsOf`), `src/server.ts` stream path; `: keepalive` every `--sse-heartbeat` s (15, 0 off), `X-Accel-Buffering: no` + `Cache-Control: no-cache`, `--max-streams` (1000, 0 off) answers 503 `service_unavailable` `extras.reason=stream_limit` + `Retry-After: 5` before any RPC call; gauge `stellar_port_sse_open_streams` via new `PrometheusMetricsOptions.gauges` (no contract change). Tests `test/sse-operations.test.ts` (real sockets, fake `setInterval`), `test/observability-metrics.test.ts` |
| Graceful shutdown | done | `src/shutdown.ts` (`shutdownServer`, `exitOnSignals`), CLI `--shutdown-timeout` (10 s). SIGTERM/SIGINT: stop accepting, end streams, wait for in-flight, destroy after timeout, exit 0; second signal exit 1. `test/cli-process.test.ts` runs the real CLI in a child process (vite-node, fixture-backed local JSON-RPC): stream ended, 1.5 s in-flight request answered 200, new connection refused, exit 0; 0.5 s timeout path exits 0 and cuts the request; SIGINT path |
| `--log-level` and JSON logs | done | CLI `createLogger`/`parseLogLevel`: `listening` (RPC host only), network check, meta-index errors, 5xx `request failed` (route template, redacted), `payment stream failed`, shutdown lines. stdout listen line unchanged; the old plain stderr lines are now JSON (documented). Tests in `test/cli-process.test.ts` and `test/sse-operations.test.ts` |
| Deployment and operations docs, runbooks | partial | `docs/operations/deployment.md` (image, compose, nginx/Caddy/HAProxy/ALB SSE notes, slow-network `NODE_OPTIONS`), `docs/operations/runbook.md` (upstream down, pruned window, incomplete accounts, SSE drops, cardinality). All alert thresholds are proposals, not measured |

## Integration (2026-12-03)

Done on `main`: `PortOptions.metrics`, `GET /metrics`, upstream instrumentation
(Person 1), CLI `createPrometheusMetrics()` with `--no-metrics`, exports of
`src/observability/` and the contract types from `src/index.ts`. Upstream
failures are 503 `upstream_unavailable` and SSE errors end the stream with an
error frame (Person 1, `errors.test.ts`).

Closed on `ws2/person-3` (2026-12-03): SSE heartbeat, `X-Accel-Buffering: no`,
stream limit + gauge, graceful SIGTERM/SIGINT drain, `--log-level` wiring.

`src/server.ts` changes (for Person 1's merge): `PortOptions.sse` and
`PortOptions.logger`; `createPortServer` builds an `SseStreams` per server,
sets `Connection: close` while draining and logs 5xx; `handle` and
`streamPayments` take the `SseStreams` (the unused `request` parameter of
`streamPayments` was dropped); stream headers come from `SSE_HEADERS`.

Round 2 additions (coordinator, from Person 2's live SSE parity run):
payment SSE frames carry the REST record `_links` (`formatPaymentFrame(payment, base)`
via `withPaymentLinks`; test compares a streamed frame with the REST record;
seen live in the container smoke); CLI `codemod --target <port|rpc>`
(default `port`; the rpc child-process test is `skipIf` until
`migrateSource` has the target, i.e. it must be verified after merging
main); dashboard cases table filterable by outcome, unknown grouped by
reason with SSE event (`#id=`) counts, truncation "not reported" vs > 0,
scan `matrix` row.

Container smoke 2026-12-03 (Podman 6.1.3, `--format docker`, testnet RPC):
healthcheck healthy, SSE headers, 6 live frames with `_links`, 3 keepalives,
gauge 1, `podman stop` 0.31 s exit 0 with `drained streams_closed: 1`
(deployment.md). Podman's default OCI format drops `HEALTHCHECK`.

Contract: no change requested. `ParityReport.cases`, `truncatedCases`,
`truncatedMismatches`, `ScanFinding.column`/`matrix` exist on `ws2/person-2`
only; the dashboard validates them as optional.

Open: CI not yet run on GitHub Actions; Compose itself not run (no compose
provider); load numbers for `--max-streams` and alert thresholds unmeasured.
