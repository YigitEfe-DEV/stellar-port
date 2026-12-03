# Person 2 — Migration tooling status

**Source:** no Person 2 roadmap file was available. This backlog is derived
from roadmap 1 (section 1 "Kişi 2", section 5 handoff column, weeks 2, 8, 11,
12, 14, 15). Replace it when the real roadmap is added.

Last update: 2026-12-03. Tool guarantees: [../migration.md](../migration.md).

| Item | Status | Evidence / gap |
| --- | --- | --- |
| Independent Parity Engine (no runtime transformation imports), `ParityReport` | done | `src/migration/parity/`; `test/migration/parity.test.ts` (16 tests), import boundary `test/migration/parity-boundary.test.ts` |
| Golden corpus from captured fixtures | done | `loadHorizonCorpus`/`runCorpus`; all 17 Horizon captures of `testnet/2026-12-01` replayed; `test/migration/golden-corpus.test.ts` |
| Differential test runner: Port vs Horizon (fixture) | done (fixture) / open (live) | in-process Port over `test/support/fixture-rpc.ts` (captured RPC only). Live runs: use `shadow`; no live run recorded yet |
| Shadow Mode: read-only mirroring, never duplicate a submission | done | `src/migration/shadow/`; `test/migration/shadow.test.ts` ("forwards POST /transactions to the primary exactly once and never mirrors it", "does not forward a failed submission twice", isolation, redaction, bounded queue, HEAD, gzip, SSE) |
| Dependency scanner (`ScanReport`) for Horizon SDK usage | done | `src/migration/scan/`; `test/migration/scan.test.ts` |
| Codemod: Horizon client to Port and RPC-native targets | partial | textual `migrateSource` unchanged; RPC-native rewrite not started (scanner reports the RPC-native method per call site) |
| Exit Readiness Engine (`ReadinessReport`) | done | `src/migration/readiness/`; `test/migration/readiness.test.ts` |
| CLI `parity`, `shadow`, `scan`, `readiness` | done | `src/migration/cli.ts`; `test/migration/cli.test.ts`. `shadow` command itself only smoke-registered; behaviour tested on `createShadowProxy` |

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

## Open

- Live parity run (Shadow Mode against horizon-testnet + a testnet Port) and its report.
- Capture a paired RPC set where Horizon and RPC are read at the same ledger, so the account record needs no skew exclusion.
- Codemod RPC-native targets.
- SSE parity harness (roadmap week 9/10): Shadow Mode proxies streams but does not compare them.

## Requests to other workstreams

- Contract (`src/contracts.ts`, not edited): `ParityReport` has no per-case
  list or unknown reasons; propose optional `cases?: {endpoint, request,
  outcome, reason?}[]` and `truncatedMismatches?: number` (Shadow Mode caps
  kept mismatch details at 10 000; totals stay exact). `ScanFinding` could
  carry `column` and the matrix reference.
- Runtime: out-of-profile routes (`/operations`, `/ledgers/*`, `/effects`, ...)
  answer `404 not_found`; the matrix promises `unsupported_endpoint`. With it
  the Parity Engine would count them as `unknown` instead of `status_mismatch`.
