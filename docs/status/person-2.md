# Person 2 — Migration tooling status

**Source:** no Person 2 roadmap file was available. This backlog is derived
from roadmap 1 (section 1 "Kişi 2", section 5 handoff column, weeks 2, 8, 11,
12, 14, 15). Replace it when the real roadmap is added.

Last update: 2026-12-03. Tool guarantees: [../migration.md](../migration.md).

| Item | Status | Evidence / gap |
| --- | --- | --- |
| Independent Parity Engine (no runtime transformation imports), `ParityReport` | done | `src/migration/parity/`; `test/migration/parity.test.ts` (16 tests), import boundary `test/migration/parity-boundary.test.ts` |
| Golden corpus from captured fixtures | done | `loadHorizonCorpus`/`runCorpus`; all 17 Horizon captures of `testnet/2026-12-01` replayed; `test/migration/golden-corpus.test.ts` |
| Differential test runner: Port vs Horizon (fixture) | done (fixture) / done (live, once) | in-process Port over `test/support/fixture-rpc.ts` (captured RPC only). Live Shadow Mode run 2026-12-03: see below |
| Report extensions: `ParityReport.cases`, `truncatedMismatches`, `truncatedCases`; `ScanFinding.column`, `matrix` | done | optional fields in `src/contracts.ts`; `test/migration/parity.test.ts`, `shadow.test.ts`, `scan.test.ts` |
| SSE parity harness + CLI `parity-sse` | done | `src/migration/parity/sse.ts`; `test/migration/sse-parity.test.ts` (14 tests: two fake SSE servers, Last-Event-ID reconnect, duplicate, gap, order, amount, timeout, status, CLI) |
| Shadow Mode: read-only mirroring, never duplicate a submission | done | `src/migration/shadow/`; `test/migration/shadow.test.ts` ("forwards POST /transactions to the primary exactly once and never mirrors it", "does not forward a failed submission twice", isolation, redaction, bounded queue, HEAD, gzip, SSE) |
| Dependency scanner (`ScanReport`) for Horizon SDK usage | done | `src/migration/scan/`; `test/migration/scan.test.ts` |
| Codemod: Horizon client to Port and RPC-native targets | partial | Port target unchanged (default). RPC target `migrateSource(src, { target: "rpc" })`: client, testnet URL, `loadAccount`, import; everything else reported as `manual`. `test/migration/codemod-rpc.test.ts`. Open: CLI flag (`src/cli.ts`, Person 3), more call rewrites |
| Exit Readiness Engine (`ReadinessReport`) | done | `src/migration/readiness/`; `test/migration/readiness.test.ts` |
| CLI `parity`, `parity-sse`, `shadow`, `scan`, `readiness` | done | `src/migration/cli.ts`; `test/migration/cli.test.ts`. `shadow` command itself only smoke-registered; behaviour tested on `createShadowProxy` |

## Golden corpus result (observed 2026-12-03, Port at `b2b4f4f`)

Reference: Horizon testnet captures 2026-12-01. Candidate: Port in-process over
the captured RPC responses only.

| Run | compared | equivalent | unknown | mismatched | financial mismatches |
| --- | --- | --- | --- | --- | --- |
| Full corpus, strict | 17 | 7 | 2 | 8 | 10 |
| Payments anchor page + account record, capture skew excluded | 2 | 2 | 0 | 0 | 0 |

Per capture:

- equivalent: `payment_anchor_page`, all six `error_*` (400 cursor/order/limit/account id, 404 account, 404 tx).
- unknown (fixture gap, not Port): `account_from_payments`, `payments_recent_desc`. The RPC fixture covers only ledger 6028204; these pages span older ledgers.
- `account_from`: 6 mismatches, all capture skew. Horizon was captured at ledger 6028204, the RPC entry at 6028209: balance differs by exactly 10 000 100 stroops (the 1 XLM anchor payment + 100 stroops fee), `sequence` +1, `sequence_*`, `last_modified_ledger`; `last_modified_time` absent because the `getLedgers` fixture does not hold ledger 6028209 (Port lists it in `port_completeness.unavailable_fields`). Financial: 2.
- `transaction_anchor`: Port returns the raw RPC transaction (D15). Financial: 8 (`hash`, `fee_*`, `max_fee`, `source_account*`, `successful`).
- `root`: fields and `_links` missing (D12).
- status 404 instead of 200 (not implemented): `ledger_anchor`, `ledgers_page_asc`, `transactions_in_ledger`, `payments_in_ledger` (`/ledgers/{sequence}/payments`), `payment_invoke_host_function` (`/operations/{id}`, out of profile but answered `not_found`, not `unsupported_endpoint`).

## Live Shadow Mode run (observed 2026-12-03 08:58 UTC, Port at `834f162`)

Read only: 13 GET requests through `stellar-port shadow --primary
https://horizon-testnet.stellar.org --port-url http://127.0.0.1:8781` (Port:
`serve --rpc https://soroban-testnet.stellar.org`, no `--trustline-asset`, no
account key provider). No POST/PUT/DELETE sent. Ledgers 6052927-6052932.
Report bodies are not committed.

| compared | equivalent | unknown | mismatched | financial mismatches | dropped | candidate errors | truncated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 13 | 5 | 1 | 7 | 29 | 0 | 1 | 0 |

Equivalent: `/ledgers/{sequence}` (2 ledgers), 400 bad account id, 400
`limit=500`, 404 unknown transaction.

Triage per mismatched / unknown case:

| Request | Mismatches (financial) | Category | Triage |
| --- | --- | --- | --- |
| `GET /` | 25 (0) | field_mismatch | known: D12 partial. 17 Horizon `_links` absent, `payments` template lacks `include_failed`; `core_supported_protocol_version`, `horizon_version`, `history_elder_ledger` (RPC window) differ by design; 4 ledger/time fields +1 ledger = **time skew** |
| `GET /ledgers?order=desc&limit=3` | 4 (2) | extra/missing record, pagination | **time skew**: Port answered one ledger later (newest 6052930 vs 6052929); window shifted by one |
| `GET /transactions?order=desc&limit=3` | 8 (6) | extra/missing record, pagination | **time skew**: Port answered after newer transactions closed; same shape, shifted window |
| `GET /transactions/{hash}` | 1 (1) | field_mismatch `/fee_meta_xdr` absent | known, by design: not in `getTransaction`; listed in `port_completeness.unavailable_fields`. Financial flag from the `fee_*` rule |
| `GET /accounts/{id}` | 10 (7) | balances | **real gap, documented**: account holds a USDC trustline; without `--trustline-asset` or a key provider Port returns only native and marks `port_completeness.balances: incomplete` (subentries 1, accounted 0). Clients that ignore the marker see a wrong balance list |
| `GET /payments?order=desc&limit=5` | 12 (10) | extra/missing record, pagination | mostly **real gap**: Horizon's newest records are `invoke_host_function`/`account_merge`/`create_account`, which Port does not produce yet (inventory, week 06); some skew on top |
| `GET /payments?cursor=…&limit=3` | 5 (3) | missing_record, pagination | **real gap**: the 3 Horizon records are `invoke_host_function` (after a `create_account` cursor); Port returned an empty page |
| `GET /accounts/{id}/payments?order=desc&limit=5` | unknown | candidate error: TimeoutError (20 s) | **real gap**: Port answered `503 upstream_unavailable` (`getEvents` timeout) after 57 s (desc) and 32 s (asc) on a re-check; account payment scans over the RPC window are too slow on public testnet RPC |

Live SSE check (same session, `parity-sse --path /payments --cursor
25997140689969152 --max-events 20`): 21 compared, 0 equivalent, 2
mismatched, 19 unknown (outside window), 19 financial. 19 `missing_record`:
the Horizon stream had 10 `invoke_host_function`, 5 `create_account`, 3
`account_merge`, 2 `payment`; Port streams only `payment` (**real gap**, same
as REST). The one comparable payment matched on every field except
`_links`, which Port's SSE frames omit (**real gap** in the stream body). The
Horizon stream closed once and the harness resumed it with `Last-Event-ID`.

## Open

- Repeat the live run with `--trustline-asset` / `--account-keys-horizon` and after the payment-type work (week 06); a longer run with a cursor-pinned request set to separate skew from gaps automatically.
- Capture a paired RPC set where Horizon and RPC are read at the same ledger, so the account record needs no skew exclusion.
- Codemod RPC-native target: CLI `--target rpc` (needs `src/cli.ts`), rewrites beyond the client/`loadAccount` cases.
- Shadow Mode still proxies streams without comparing them; use `parity-sse` for streams.

## Requests to other workstreams

- Contract: done (2026-12-03). Optional `ParityReport.cases`,
  `truncatedCases`, `truncatedMismatches`, `ScanFinding.column`, `matrix`.
- Dashboard (Person 3): show `cases` as a table (filter by outcome, group
  unknown by `reason`), a "details truncated" warning when
  `truncatedMismatches`/`truncatedCases` > 0 (absent = not reported), and
  `file:line:column` plus the `matrix` row in scan findings. Requests with
  `#id=` are SSE event cases from `parity-sse`.
- Runtime (Person 1): `/accounts/{id}/payments` times out on public testnet
  RPC (503 after 32-57 s); `/payments` lacks `create_account`,
  `account_merge`, `invoke_host_function` records (live REST and SSE).
- Streams (Person 3, `src/sse.ts`): SSE payment frames have no `_links`;
  Horizon's stream records carry the same `_links` as REST.
- Runtime: out-of-profile routes (`/operations`, `/ledgers/*`, `/effects`, ...)
  answer `404 not_found`; the matrix promises `unsupported_endpoint`. With it
  the Parity Engine would count them as `unknown` instead of `status_mismatch`.
