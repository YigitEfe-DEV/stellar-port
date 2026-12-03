# Runbook

For operators of a Port instance. Port is pre-alpha and read only.

**Every threshold in this file is a proposal.** None comes from a load test
or a production incident. Calibrate them on pilot hardware (roadmap 1,
week 13) and record the measurement next to each one.

Metric names are those of `createPrometheusMetrics()` in `src/observability/`,
served at `GET /metrics` unless Port runs with `--no-metrics`. Logs are JSON
lines on stderr (`--log-level`, configuration.md "Logs").

## Quick probes

```bash
curl -s  http://127.0.0.1:3000/ | jq .                     # health + RPC window
curl -s 'http://127.0.0.1:3000/payments?limit=1&order=desc' # newest payment
curl -sN -H 'Accept: text/event-stream' 'http://127.0.0.1:3000/payments?cursor=now'
```

`GET /` maps RPC `getHealth`: `history_elder_ledger` / `core_elder_ledger`
are the oldest ledger RPC still holds, `history_latest_ledger` the newest.

## Upstream RPC down or slow

**Symptoms.** `GET /` and most routes answer 503 `upstream_unavailable`
(`extras.upstream_method`, `extras.reason`). stderr shows `request failed`
lines with `status` 503. The container healthcheck turns `unhealthy`. Open
SSE streams tolerate 5 transient failures in a row (2 s apart), then end with
an `event: error` frame and a `payment stream failed` log line; clients
reconnect from their last id.

**Check.**

1. From the Port host, call RPC directly:
   `curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' $RPC`.
2. If curl works but Port fails with `ETIMEDOUT`, see deployment.md
   "Slow networks" (`NODE_OPTIONS`).
3. Check provider status and rate limits (HTTP 429 shows up as errors).

**Act.** Point `--rpc` at another provider for the same network and restart.
Check `--network` still matches. Restarting drops SSE streams; clients
reconnect from their cursor.

**Metrics (proposed alerts).**

| Alert | Expression (PromQL) | Proposed threshold |
| --- | --- | --- |
| RPC error ratio | `sum(rate(stellar_port_upstream_requests_total{outcome!="ok"}[5m])) / sum(rate(stellar_port_upstream_requests_total[5m]))` | > 5 % for 5 min |
| RPC timeouts | `sum(rate(stellar_port_upstream_requests_total{outcome="timeout"}[5m]))` | > 0 for 10 min |
| RPC latency p95 | `histogram_quantile(0.95, sum by (le, method) (rate(stellar_port_upstream_request_duration_seconds_bucket[5m])))` | > 2 s for 10 min |
| 5xx ratio | `sum(rate(stellar_port_http_requests_total{code=~"5.."}[5m])) / sum(rate(stellar_port_http_requests_total[5m]))` | > 1 % for 5 min |
| Port down | `up{job="stellar-port"} == 0` | 2 min |

## Pruned window (request before RPC retention)

RPC keeps a sliding window of ledgers (about 7 days on testnet; provider
dependent). Port has no archive.

**Symptoms.** 410 `before_history` with `extras.oldest_ledger`, or short
pages near the window edge. SSE resumes from an old cursor fail the same way.

**Check.** Compare the cursor's ledger with `history_elder_ledger` from
`GET /`. A Horizon TOID cursor holds the ledger in its top 32 bits:
`ledger = cursor >> 32`.

**Act.** This is expected behaviour, not an outage. Tell the client the data
is outside the window. Do not "fix" it by returning an empty page: unknown is
never empty (ADR-002). Longer history needs an archive source that Port does
not have yet.

**Metric (proposed).** `sum(rate(stellar_port_http_requests_total{code="410"}[15m]))`
above its normal baseline means clients replay from too far back (for
example after a long outage).

## Incomplete accounts

RPC cannot list an account's trustlines, offers or data entries. Port checks
what it found against the account's `numSubEntries` (ADR-003).

**Symptoms.** `port_completeness.balances = "incomplete"` in account
documents (`--incomplete-accounts mark`), or 501 `Incomplete Account Data`
(`--incomplete-accounts error`). `port_completeness.providers` lists what was
used.

**Check.**

1. Which providers are on: `--trustline-asset`, `--account-keys-horizon`,
   `--account-keys-meta-index`.
2. Meta index just started? It only knows subentries touched since
   `--meta-index-start` (or the retention edge) and lives in memory, so a
   restart empties it.
3. Meta index loop errors appear on stderr as JSON lines with
   `"msg":"meta index ingest failed"` and the error in `error`.

**Act.** For a pilot, run `--account-keys-horizon` plus
`--account-keys-meta-index` (ADR-003 recommendation). For financial clients
prefer `--incomplete-accounts error`, so nobody reads a short balance list as
complete. Never patch an incomplete answer to look complete.

**Metric (proposed).** `sum(rate(stellar_port_http_requests_total{route="/accounts/{id}",code="501"}[15m]))`
> 0 with `error` mode. In `mark` mode the runtime would need a dedicated
counter (not available).

## SSE streams drop

**Symptoms.** Clients reconnect at a fixed interval (60 to 100 s is typical);
proxy logs show idle timeouts.

**Check.**

1. `curl -sN -H 'Accept: text/event-stream' 'http://127.0.0.1:3000/payments?cursor=now'`
   directly on the Port host must print `: keepalive` every
   `--sse-heartbeat` seconds (default 15). Through the proxy it must too;
   if it does not, the proxy buffers.
2. Was the heartbeat turned off (`--sse-heartbeat 0`) or set above the proxy
   idle timeout?

**Act.** Keep `--sse-heartbeat` below the shortest idle timeout on the path
(Cloudflare 100 s, ALB 60 s default). Turn off proxy buffering
(deployment.md, "Reverse proxy"). Reconnects are safe: clients resume from
their last cursor, inside the retention window.

## SSE stream limit reached

**Symptoms.** Stream requests answer 503 `service_unavailable` with
`extras.reason = "stream_limit"` and `Retry-After: 5`. REST requests still
work. `stellar_port_sse_open_streams` equals `--max-streams`.

**Check.** Is the stream count real demand or leaked connections? Compare the
gauge with the proxy's open connection count. Each stream polls RPC
`getEvents` every 2 s, so `stellar_port_upstream_requests_total{method="getEvents"}`
grows with it.

**Act.** Add instances behind the proxy, or raise `--max-streams` only if RPC
quota, file descriptors (`ulimit -n`) and memory allow. Do not set it to 0
(no limit) in production.

**Metric (proposed).** `stellar_port_sse_open_streams / <max-streams> > 0.8`
for 10 min. Requests refused by the limit show up as
`stellar_port_http_requests_total{route=~".*payments",code="503"}` (shared
with upstream failures; check the logs or the `extras.reason`).

## Restart and rolling deploy

On SIGTERM Port drains (configuration.md, "Shutdown"): no new connections,
open streams end, in-flight requests get up to `--shutdown-timeout`
(default 10 s), then exit 0. stderr shows `shutting down` then `drained` or
`shutdown timeout, open connections destroyed`.

* Keep the orchestrator's kill timeout above `--shutdown-timeout`
  (Compose `stop_grace_period: 15s`, Kubernetes
  `terminationGracePeriodSeconds`, `docker stop --time`).
* Take the instance out of the load balancer first (readiness), so new
  stream requests do not get the `shutting_down` 503.
* Each open stream reconnects once; the client resumes from `Last-Event-ID`.
* Exit code 1 after a signal means a second signal cut the drain short.

## Dashboard shows nothing or the wrong thing

* "unknown schema tag": the file is not a `stellar-port/*@1` report. The
  dashboard rejects it on purpose.
* Warnings such as "totals do not add up": the report rendered but its totals
  are inconsistent; raise it with the migration workstream.
* "Sample data" banner: a file is tagged `"sample": true` or named
  `*sample*`. It is a hand-written example, not a result.
* Live status 404: the dashboard server was started without `--port-url`,
  or Port runs with `--no-metrics` (`/metrics` is then 404).
* Parity notes "N mismatch records were dropped by the producer's cap": the
  report sets `truncatedMismatches`; totals are exact, the table is partial.

## Metric cardinality

Route and method labels are capped (64 each by default). Overflowing values
are counted as `other` and in `stellar_port_metrics_label_overflow_total`.
Proposed alert: `increase(stellar_port_metrics_label_overflow_total[1h]) > 0`
means the runtime passes raw paths instead of route templates; fix the
runtime call, do not raise the cap.
