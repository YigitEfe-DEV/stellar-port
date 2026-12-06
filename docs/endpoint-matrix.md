# Endpoint matrix — Payments / Wallet profile

Version 0 (week 01). Source of truth for what Port claims to support. A row
moves to **supported** only when its fields pass against the paired fixtures in
`test/fixtures/` and Person 2's independent parity run.

Status values: `supported` · `partial` · `experimental` · `unsupported` · `planned`.
Week 02: `payments` (successful `payment` operations only) and `accounts/{id}`
(sub-profile) are `partial`; everything else is `planned`. See
[inventory.md](inventory.md) for the defects fixed and still open.

Evidence column refers to `test/fixtures/testnet/2026-12-01/{horizon,rpc}/*.json`.

## Shared query semantics (all list endpoints)

| Aspect | Horizon behaviour | Port plan | Open question |
| --- | --- | --- | --- |
| `limit` | 1..200, default 10; `201` → 400 `bad_request` (fixture `error_limit_too_large`) | **Done (week 03)**: same bounds, same reasons | — |
| `order` | `asc` / `desc`; other → 400 (fixture `error_bad_order`) | **Done**: same | — |
| `cursor` | Decimal TOID string; `now`; garbage → 400 (fixture `error_bad_cursor`) | **Done**: exclusive TOID kept as string/bigint; mapped to RPC `pad19(H−1)-4294967294` | Mapping verified on single- and multi-operation transactions (fake RPC) and on live testnet pages |
| HAL envelope | `_links.{self,next,prev}`, `_embedded.records[]` | **Done**: identical to Horizon on live testnet with the same base URL | — |
| SSE | `Accept: text/event-stream` switches a list endpoint to streaming; `Last-Event-ID` / `cursor` resume | Negotiation and start point done; reconnect, backfill, `Last-Event-ID` are week 09 | Precedence of `Last-Event-ID` vs `cursor` to verify |
| Errors | Problem JSON: `type`, `title`, `status`, `detail`, optional `extras` | **Done** for 400/404/410; **done (2026-12-03)**: 501 `unsupported_endpoint` (out-of-profile routes, any non-GET) and 503 `upstream_unavailable` (`extras.upstream_method`, `extras.reason`). Both are Port extensions under Horizon's type base; Horizon itself never emits them | Exact Horizon status for rate limit (429) to capture |
| History | Full history (`history_elder_ledger` 128 on testnet) | RPC window only; cursor below it → `410 before_history` (Horizon's own type) | Provider choice (week 05/07) |

## P0

### `GET /` — root

| Item | Detail |
| --- | --- |
| RPC methods | `getNetwork` (passphrase, protocol), `getVersionInfo` (version, core version, protocol), `getHealth` (latest/oldest ledger, retention), `getLatestLedger` |
| Horizon fields | `horizon_version`, `core_version`, `ingest_latest_ledger`, `history_latest_ledger`, `history_latest_ledger_closed_at`, `history_elder_ledger`, `core_latest_ledger`, `network_passphrase`, `current_protocol_version`, `supported_protocol_version`, `core_supported_protocol_version`, `_links` |
| Mapping | `history_elder_ledger` = RPC `oldestLedger` (not Horizon's 128); `horizon_version` = `port-<semver>`; add `port_capabilities` extension object |
| Known incompatibility | Elder ledger differs from Horizon by design; clients that assume full history must read it. No `friendbot` link |
| Errors | RPC down → 503 `upstream_unavailable` |
| Evidence | `horizon/root`, `rpc/getNetwork`, `rpc/getVersionInfo`, `rpc/getHealth` |
| Status | `partial` (2026-12-02): every Horizon root field except `core_supported_protocol_version` (listed in `port_capabilities.unavailable_fields`); ledger, time, passphrase and protocol values equal `horizon/root` except `history_elder_ledger` (by design). `_links` (2026-12-03): Horizon's full set in Horizon's order from `publicBaseUrl` (`horizon/root`, `horizon/root_latest`), out-of-profile targets answer 501; `friendbot` omitted (Horizon writes it only when configured; Port has no friendbot setting); plus `port_capabilities`. `history_latest_ledger_closed_at` from `getHealth.latestLedgerCloseTime`, format verified against the same ledger (`rpc/getLedgers_root_latest`). Tests `capabilities.test.ts`, `root-links.test.ts` |
| Extension | `GET /port/capabilities`: `CapabilityManifest` (`src/contracts.ts`) from getNetwork/getVersionInfo/getHealth/getLatestLedger |
| Current code | D12 fixed |

### `GET /payments` and `GET /accounts/{id}/payments` (REST + SSE)

| Item | Detail |
| --- | --- |
| RPC methods | `getEvents` with `type: "contract"`, topic filters `transfer`/`mint`/`burn`/`clawback` (account: 5 patterns on the address topics); `getTransaction`/`getTransactions` for envelope, result and meta of every located operation |
| Horizon fields (`payment`) | `id`, `paging_token`, `transaction_successful`, `source_account`, `type`, `type_i`, `created_at`, `transaction_hash`, `asset_type`, `asset_code`, `asset_issuer`, `from`, `to`, `amount`, `_links` |
| Other record types in Horizon `/payments` | `create_account` (`funder`, `account`, `starting_balance`), `account_merge` (`account`, `into`), `path_payment_strict_*` (`source_*`, `path`), `invoke_host_function` (`asset_balance_changes`) |
| Sort / filter | `order`, `cursor`, `limit`, `include_failed`, `join=transactions` |
| Mapping rules | Amount: i128 stroops → 7-decimal string, exact (bigint). Asset: SEP-11 string in `topic[3]` → `asset_type`/`asset_code`/`asset_issuer`. Hash: `txHash`. Paging token: operation TOID (hypothesis: event TOID prefix + op index + 1). An event only locates an operation (its contract must be the SAC of its SEP-11 asset); the record comes from envelope/result/meta as Horizon `Details()` builds it. `invoke_host_function` is listed when it emitted a SAC transfer/mint/burn/clawback (Horizon `IsPayment()`); SEP-41 tokens go to the extended feed (ADR-001). |
| Known incompatibility | D19: an account feed misses operations where the account is only an issuer of a minted/burned asset or only the source of an `invoke_host_function` (no event names it). `CreateContract` host functions with SAC events and meta-V3 SAC events → 501 `unsupported_record`. `fee` events never become payments. D20 (fixed 2026-12-06): the stream carried only `payment` records, now the same records as the REST page |
| Coverage | RPC retention only. Cursor older than `oldestLedger` → explicit coverage error (RPC returns `-32600`; fixture `rpc/getEvents_pruned`) |
| Evidence | 2026-12-01: `horizon/payment_anchor_page`, `horizon/payments_in_ledger`, `horizon/account_from_payments`, `rpc/getEvents_anchor_ledger`, `rpc/getEvents_transfer_only`. 2026-12-03: `horizon/payments_ledger_*`, `horizon/account_payments_ledger_*`, `rpc/getEvents_ledger_*`, `rpc/getTransaction_ledger_*` (7 ledgers, all six types) |
| Status | `partial` (2026-12-06): REST lists `payment`, `create_account`, `path_payment_strict_send`, `path_payment_strict_receive`, `account_merge`, `invoke_host_function` of successful transactions; 7 captured ledgers equal Horizon record by record (`payment-records.test.ts`). The event stream (2026-12-06) carries the same records as the page, with the same `_links`: the 7 captured ledgers replayed through the stream equal Horizon `/ledgers/{L}/payments` record by record (`sse-records.test.ts`). Account scans are bounded: 4096-ledger windows, 15 s page budget; a budget-cut page carries `port_paging: { truncated, reason }` and a resumable `next`. Missing: D19, `include_failed=true` (400), `join` (400), SSE reconnect |
| Current code | D17 fixed: SSE ends with an `event: error` problem frame (pruned cursor, malformed answer, transient failures beyond 5 in a row); cursor below the window → 410 before the stream opens; a transfer whose transaction cannot be read fails the page/stream (503) instead of being skipped |

## P1

### `GET /transactions/{hash}` and `GET /transactions`

| Item | Detail |
| --- | --- |
| RPC methods | `getTransaction` (single, `status` SUCCESS/FAILED/NOT_FOUND), `getTransactions` (list by ledger range, `pagination.cursor`) |
| Horizon fields | `id`, `paging_token`, `successful`, `hash`, `ledger`, `created_at`, `source_account`, `source_account_sequence`, `fee_account`, `fee_charged`, `max_fee`, `operation_count`, `envelope_xdr`, `result_xdr`, `fee_meta_xdr`, `memo_type`, `memo`, `signatures`, `preconditions`, `_links` |
| Mapping | Decode `envelopeXdr` for source, sequence, max fee, ops, memo, signatures, preconditions; `resultXdr` for `fee_charged`, success; `feeBump` for `fee_account`; `applicationOrder` for TOID |
| Known incompatibility | `fee_meta_xdr` vs RPC `resultMetaXdr` — format to confirm; `result_meta_xdr` removed from Horizon; NOT_FOUND inside vs outside retention must give different errors |
| Errors | Unknown hash in window → 404; hash outside window → cannot be distinguished by RPC alone → `coverage_gap` note in 404 `extras` |
| Evidence | `horizon/transaction_anchor`, `horizon/transactions_in_ledger`, `horizon/error_tx_not_found`, `rpc/getTransaction_anchor`, `rpc/getTransactions_anchor`, `rpc/getTransaction_not_found` |
| Status | `GET /transactions/{hash}`: `partial` (2026-12-03). 11 testnet transactions reproduced byte-for-byte in field order, links included, except `fee_meta_xdr`: RPC getTransaction has no fee-processing changes (they are in the ledger's `LedgerCloseMeta`), so it is omitted and listed in `port_completeness.unavailable_fields`. Fee bump (`fee_bump_transaction`, `inner_transaction`), muxed sources, memos and V2 preconditions are decoded but have no fixture. 404 carries `extras.oldest_ledger`/`latest_ledger` (window searched). Malformed hash → 404 without an RPC call (Horizon behaviour not captured). `GET /transactions`: `partial` (2026-12-03): records and next/prev cursors equal `horizon/transactions_in_ledger` (same 10 records, served from `/transactions` over a fake window holding ledger 6028204); `include_failed` supported, `join` 400, streaming 501; asc follows RPC cursors (TOID), desc scans ledger windows backwards; 20 getTransactions calls per page, then `next` at the scan position; cursor below the window, or a desc page with nothing left in it, → 410 |
| Current code | D15 fixed (`src/transactions.ts`) |

### `GET /ledgers/{sequence}` and `GET /ledgers`

| Item | Detail |
| --- | --- |
| RPC methods | `getLedgers` (`hash`, `sequence`, `ledgerCloseTime`, `headerXdr`, `metadataXdr`) |
| Horizon fields | `id`, `paging_token`, `hash`, `prev_hash`, `sequence`, `successful_transaction_count`, `failed_transaction_count`, `operation_count`, `tx_set_operation_count`, `closed_at`, `total_coins`, `fee_pool`, `base_fee_in_stroops`, `base_reserve_in_stroops`, `max_tx_set_size`, `protocol_version`, `header_xdr`, `_links` |
| Mapping | Header XDR → prev hash, coins, fee pool, base fee/reserve, max tx set size, protocol. Counts from `metadataXdr` (tx results) |
| Known incompatibility | Deep history only on data-lake-backed providers; public SDF testnet RPC is bounded by `oldestLedger` |
| Evidence | `horizon/ledger_anchor`, `horizon/ledgers_page_asc`, `rpc/getLedgers_anchor` |
| Status | `partial` (2026-12-03): `GET /ledgers/{sequence}` reproduces `horizon/ledger_anchor` byte for byte (all fields, links). `GET /ledgers` reproduces the `_links` of `horizon/ledgers_page_asc` and its first record; the other two records are synthetic (only one ledger captured). Paging token = TOID `(seq, 0, 0)`; desc reads ascending and reverses. Below the RPC window → 410 `before_history`; above the latest ledger → 404; malformed sequence → 404 (Horizon not captured); `Accept: text/event-stream` → 501. Each record decodes the ledger's `LedgerCloseMeta` (~700 KB on testnet, ~30 ms) for counts |
| Current code | `src/ledgers.ts` |

### `GET /accounts/{id}`

| Item | Detail |
| --- | --- |
| RPC methods | `getLedgerEntries` (account, trustline, pool-share, data and offer keys; ≤200 per call, one ledger), `getLedgers` (close time of `last_modified_ledger`) |
| Horizon fields | `id`, `account_id`, `sequence`, `sequence_ledger`, `sequence_time`, `subentry_count`, `inflation_destination`, `home_domain`, `last_modified_ledger`, `last_modified_time`, `thresholds`, `flags`, `balances[]`, `signers[]`, `data`, `num_sponsoring`, `num_sponsored`, `sponsor`, `paging_token`, `_links` — all produced |
| Key enumeration | `AccountDataProvider` (ADR-003): `static`, `horizon-temporary`, `ledger-meta-index` |
| Completeness | `numSubEntries` = signers + trustlines + data + offers + 2×pool shares; `port_completeness` extension (`balances`, `data`, `as_of_ledger`, `subentries`, `providers`, `failed_providers`, `unavailable_fields`) |
| Errors | Malformed id → 400 (fixture `error_bad_account_id`); missing → 404; inconsistent multi-call snapshot → 503; incomplete in error mode → 501 |
| Status | `supported` with `horizon-temporary` (six live accounts byte-identical); `partial` with `ledger-meta-index` alone (accounts untouched since ingestion start are `incomplete`) |
| Evidence | `horizon/account_from`, `rpc/getLedgerEntries_account_from`, live comparison in [inventory.md](inventory.md) week 05 |

## P2

### `POST /transactions`

| Item | Detail |
| --- | --- |
| RPC methods | `sendTransaction` (PENDING / DUPLICATE / TRY_AGAIN_LATER / ERROR), then `getTransaction` polling |
| Horizon behaviour | Synchronous: waits for inclusion, returns transaction record or 400 `transaction_failed` with `extras.result_codes`; 504 on timeout |
| Plan | Feature flag, off by default; signed envelope only; network check; never auto-resubmit on ambiguous result; status lookup by hash |
| Evidence | none yet (no write fixtures by policy; offline replay with Person 2) |
| Current code | Not implemented |

## Out of profile (return documented `unsupported_endpoint`)

`/offers`, `/trades`, `/effects`, `/operations` (except as `_links` targets), `/liquidity_pools`, `/claimable_balances`, `/assets`, `/order_book`, `/paths/*`, `/fee_stats` (candidate: `getFeeStats`, unscheduled).

## Extended feed (not Horizon)

`GET /port/movements` — CAP-67 normalized asset movements, including SAC and
Soroban token transfers, `mint`, `burn`, `clawback`, with provenance (event id,
contract id, tx hash). Opt-in; never mixed into classic `/payments` (ADR-001).
