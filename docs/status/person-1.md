# Person 1 — Runtime status

Roadmap: `stellar-port-roadmap-kisi-1.md`. Note: the repository's own
"week NN" labels in `docs/inventory.md` do not match roadmap weeks one to one
(repository week 04 was transaction batching, not the ledger/transaction API).

| Roadmap week | Item | Status | Evidence / gap |
| --- | --- | --- | --- |
| W01 | Inventory, endpoint matrix, ADR-001/002, fixtures, CI | done | `docs/inventory.md`, `docs/endpoint-matrix.md`, `docs/adr/`, `test/fixtures/testnet/2026-12-01/` |
| W02 | RPC transport: timeout, bounded retry (reads only), cancellation | done | `src/rpc.ts` `callUpstream`/`sdkRpcBackend`; `transport.test.ts` ("times out a call that never answers", "retries a read that timed out…", "stops after the bounded number of retries", "never retries a method that is not a known read", "cancels a pending call and does not retry it"). SDK 17 has no per-request AbortSignal: abort stops the wait, socket bounded by SDK `timeout`. Concurrency limit: not done |
| W02 | Capability manifest (network, methods, retention) | done | `src/capabilities.ts`, `GET /port/capabilities`; `capabilities.test.ts` ("builds the manifest from the testnet fixtures", "serves the capability manifest"). `classicEvents` stays `unknown` (not probed). CLI refuses to start on mismatch. v1/v2 split: open (no v2 observed) |
| W02 | `GET /` from `getNetwork`/`getVersionInfo` (D12) | done | `src/root.ts`; `capabilities.test.ts` ("answers the root from getNetwork, getVersionInfo and getHealth (D12)", "uses the node's real passphrase, not the configured one"). `core_supported_protocol_version` listed unavailable. Root `_links` (2026-12-03): Horizon's full set from `publicBaseUrl` except `friendbot`; `root-links.test.ts` |
| W02 | Tests: network mismatch, timeout, unavailable method, malformed response, pruned ledger | done | `capabilities.test.ts` ("reports a network mismatch, and the CLI gate refuses to serve", "marks a method the node does not implement as unavailable…", "treats a malformed answer as unknown…"); `transport.test.ts` ("reports a pruned ledger…", "rejects a malformed answer…") |
| W03 | HAL, paging, cursor validation, base URL (D13, D14, D16, D18) | done | `http.test.ts`, `paging.test.ts`, `query.test.ts` |
| W03 | `unsupported_endpoint`, `upstream_unavailable` problems | done | `src/errors.ts`, `src/server.ts` `outOfProfileRoute`; `errors.test.ts` ("answers %s with a documented 501, never an empty page", "refuses every write: Port is read only", "answers 503 when the RPC node is down", "maps an unclassified transport error, a pruned range and an RPC error", "fails a payment page whose transaction cannot be read instead of returning it short") |
| W03 | Stream errors surface (D17) | done | `src/sse.ts`; `errors.test.ts` ("ends the SSE stream with an error frame when the cursor is pruned upstream", "answers 410 before opening a stream from a cursor below the RPC window", "retries transient failures a bounded number of times, then fails", "recovers from a transient failure and keeps streaming"). Reconnect/backfill stays W09 |
| W03 | JSON Schema / OpenAPI, profile manifest | open | |
| — | `PortMetrics` wiring (`PortOptions.metrics`, `GET /metrics`) | done | `src/metrics.ts`; `metrics.test.ts` ("serves render() at /metrics in the Prometheus text format", "answers 404 at /metrics without metrics", "reports requests by route template, never the raw path", "reports every RPC call by method and outcome", "labels a timed-out call `timeout` and another failure `error`", "keeps serving when a metrics hook throws"). CLI passes `createPrometheusMetrics()` by default (`--no-metrics` to disable); live check 2026-12-03 below |
| W04 | `GET /transactions/{hash}` as Horizon record (D15) | done | `src/transactions.ts`; `transactions.test.ts` ("reproduces horizon/transaction_anchor from rpc/getTransaction_anchor, field by field and in order", "reproduces the ten successful records of horizon/transactions_in_ledger from rpc/getTransactions_anchor", "answers 404 with the searched RPC window for an unknown hash…", "answers 503 when RPC returns XDR it cannot decode"). `fee_meta_xdr` unavailable (not in getTransaction); fee bump, muxed, memos, V2 preconditions synthetic only |
| W04 | `GET /ledgers/{seq}`, `GET /ledgers` | done | `src/ledgers.ts`; `ledgers.test.ts` ("reproduces horizon/ledger_anchor from rpc/getLedgers_anchor byte for byte, links included", "reproduces the links and records of horizon/ledgers_page_asc", "pages descending from the latest ledger and continues from next", "answers 410 for a cursor below the RPC window, in both orders, never an empty page", "answers 410 below the RPC window and 404 above the latest ledger"). Only one real ledger in fixtures; neighbours synthetic. Ledger streaming 501 |
| W04 | `GET /transactions` list | partial | `src/transactions.ts` `fetchTransactionPage`; `transactions.test.ts` ("reproduces the records and paging cursors of horizon/transactions_in_ledger", "includes failed transactions only with include_failed=true", "pages descending from the latest ledger and follows next without gaps or repeats", "answers 410 for a cursor below the RPC window", "ends an ascending page early at the call budget with next at the scan position"). Open: `/accounts/{id}/transactions`, `/ledgers/{seq}/transactions` (501), whether Horizon keeps `include_failed` in page links (not captured) |
| W04 | Transaction lookup batching (`getTransactions`) | done | `batching.test.ts`, inventory "Week 04" |
| W05 | Account snapshot, providers, completeness | done | ADR-003, `account-*.test.ts`, live parity 6 accounts |
| W06 | CAP-67 normalization beyond `payment` (create_account, path payments, account_merge, invoke_host_function) | partial | REST done: `src/payment-records.ts`; `payment-records.test.ts` ("reproduces Horizon /ledgers/%i/payments record by record, links included" for 7 ledgers of `test/fixtures/testnet/2026-12-03`, "builds a payment sent by its issuer…", "reproduces Horizon /accounts/{id}/payments for the participants of ledger %i"). SSE done (2026-12-06, D20): `src/sse.ts` uses `resolvePaymentRecords` and `paymentFilters`; `sse-records.test.ts` replays the 7 captured ledgers through the stream and gets the records of Horizon `/ledgers/{L}/payments`, field by field and in order. Open: D19 (account feed misses issuer-only / invoker-only operations), `CreateContract` host functions → 501. No live re-check yet |
| — | Account payment scans bounded in time (live 503 after 54-56 s) | done | `src/paging.ts`; `paging.test.ts` ("caps account windows at 4096 ledgers", "ends a page on its time budget…", "answers within the budget when a getEvents call never returns", "marks a budget-cut page in the HTTP body…"); live 2026-12-03: 15.0 s partial page + resumable `next` instead of 503. Open: empty truncated pages stop naive SDK loops (needs W07) |
| W07 | Durable event store (PostgreSQL), backfill | open | |
| W08 | Payments REST + extended `/port/movements` | partial | payments done; movements open |
| W09–W10 | SSE engine: heartbeat, Last-Event-ID, backpressure, fault injection | open | |
| W11 | `POST /transactions` behind flag | open | |
| W12–W16 | Shadow hooks, hardening, pilot, exit hooks, release | open | |

## Live check against testnet (2026-12-03, integrated `main`)

`stellar-port serve --rpc https://soroban-testnet.stellar.org` (RPC 30.0.1),
compared with horizon-testnet using `stellar-port parity`:

| Request | Result |
| --- | --- |
| `GET /ledgers/6052591` | equivalent (whole body) |
| `GET /transactions/{hash}` | only `/fee_meta_xdr` differs (not served by RPC `getTransaction`; listed in `unavailable_fields`) |
| `GET /transactions?order=desc&limit=10` | records and links equal except `fee_meta_xdr` on each record |
| `GET /payments?order=desc&limit=10` | not equivalent: Horizon lists `invoke_host_function` payments that Port skips (W06) |
| `GET /`, `/port/capabilities`, `/metrics` | 200; manifest reports network match; metrics count requests by route template and RPC calls by method |
| `GET /offers` | 501 `unsupported_endpoint` |
| SSE `/payments?cursor=now` | streamed live `payment` events |
