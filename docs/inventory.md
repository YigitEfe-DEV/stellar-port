# Port inventory — week 01

Status of `packages/port` at commit `0ef535d`, checked against live testnet
responses captured on 2026-12-01 (`test/fixtures/testnet/2026-12-01/`).

Environment of the capture:

| Component | Version |
| --- | --- |
| Stellar RPC (soroban-testnet.stellar.org) | `30.0.1-6b6ec60c`, captive core `stellar-core 30.0.0`, protocol 30 |
| Horizon (horizon-testnet.stellar.org) | `30.0.1-6f7cff39`, protocol 30 |
| RPC retention window | 120 960 ledgers (about 7 days), `oldestLedger` 5 907 248 |
| `@stellar/stellar-sdk` | 17.4.0 (lockfile) |
| Node.js | 22.23.1 local, 22 in CI |

## What works

| Feature | Evidence |
| --- | --- |
| Build and typecheck of `src/` | `npm run build` clean |
| Unit tests | 15 tests pass (`codemod`, `horizon`, `sse`) — all on synthetic events |
| SSE frame formatting | `formatSseFrame` emits `id`, `event`, multi-line `data` |
| Codemod | Rewrites the `Horizon` import and `new Horizon.Server(...)` textually |
| `RpcBackend` seam | Small interface, allows tests without a node |

## README claims that do not hold against real data

Each item is a defect, not a missing feature: the code returns a wrong answer
instead of an error.

| # | Claim / area | What happens on testnet | Location | Severity |
| --- | --- | --- | --- | --- |
| D1 | Payment feed built from CAP-67 | `amountOf` expects a map value. Real `transfer` events carry a bare `i128` (map only when a muxed id is present). Every real transfer is dropped. | `src/horizon.ts:198` | P0 |
| D2 | Payment feed filter | `/payments` list asks for `type: "system"`. CAP-67 events are `type: "contract"`, emitted by the asset's SAC. The page is always empty. | `src/server.ts:74-79` | P0 |
| D3 | Amounts | Amount returned in stroops (`"10000000"`); Horizon returns `"1.0000000"` for the same payment. Off by 10^7. | `src/horizon.ts:198-212` | P0, financial |
| D4 | Native balance | Same unit error on `/accounts/{id}`: stroops instead of 7-decimal string. | `src/server.ts:97` | P0, financial |
| D5 | Transaction hash | Reads `event.transactionHash`; RPC and SDK 17 return `txHash`. Hash is always `""`. | `src/horizon.ts:185`, `src/rpc.ts:43` | P0 |
| D6 | Asset of a transfer | Reads `asset` from the value map. CAP-67 puts the SEP-11 asset string in `topic[3]`. Issued assets are reported as `native`. | `src/horizon.ts:176` | P0, financial |
| D7 | Event classification | `mint`, `burn`, `clawback` are emitted as payments; `mint` has `to` at `topic[1]`, so mints are dropped or mis-attributed. `fee` is correctly ignored only by accident. | `src/horizon.ts:84,161-172` | P0 |
| D8 | Paging token | `ledger-tx-op` string. Horizon uses the operation TOID (`25890939033620481`). SDK cursors from Horizon are not accepted and vice versa. | `src/horizon.ts:177` | P0 |
| D9 | Trustlines | Account returns only the native balance. An account with trustlines looks like it has none. Roadmap forbids presenting missing data as an empty list. | `src/server.ts:94-101` | P0, financial |
| D10 | Liabilities | Hard-coded `"0"`. | `src/server.ts:98-99` | P1, financial |
| D11 | `last_modified_ledger` | Always `0` and `""`. | `src/server.ts:50` | P1 |
| D12 | `GET /` | Calls `getEvents` without `startLedger` (rejected by RPC); hard-codes protocol 30; never reads `getNetwork`/`getVersionInfo`. | `src/server.ts:160-166` | P0 |
| D13 | `/payments` | Always SSE regardless of `Accept`; never terminates; starts at ledger 0 (outside retention → error loop). | `src/server.ts:174-183` | P0 |
| D14 | `/accounts/{id}/payments` | Plain JSON array, no HAL envelope, no `limit`/`order`/`cursor`; filters an unbounded in-memory list. | `src/server.ts:194-202` | P0 |
| D15 | `/transactions/{hash}` | Returns the raw RPC object, not a Horizon transaction record. | `src/server.ts:208` | P1 |
| D16 | Errors | Only 404/500; no 400 for bad `cursor`/`limit`/`order`/account id; error body lacks `detail`/`extras` used by Horizon. | `src/server.ts:137-147` | P1 |
| D17 | Stream errors | Any RPC error is swallowed and retried forever; a pruned cursor never surfaces. | `src/sse.ts:73-79` | P0 |
| D18 | Host header | Not yet used, but no public base URL config exists for HAL links. | — | P1 |

## Facts verified on the wire (2026-12-01)

* `getEvents` result keys: `events, cursor, latestLedger, oldestLedger, latestLedgerCloseTime, oldestLedgerCloseTime`.
* Event keys: `type, ledger, ledgerClosedAt, contractId, id, operationIndex, transactionIndex, txHash, topic, value`. No `inSuccessfulContractCall` (deprecated in SDK 17).
* Native `transfer`: `topic = [sym "transfer", G-from, G-to, str "native"]`, `value = i128 stroops`, `contractId` = native SAC `CDLZFC3S…CYSC`.
* `fee` event: `topic = [sym "fee", G-from]`, `value = i128`. Not a payment.
* Event id `0025890939033620480-0000000000` = zero-padded TOID of (ledger, tx order, op 0) + event index. The Horizon payment for the same operation has paging token `25890939033620481` (operation index 1-based in TOID). Mapping holds for one sample; must be verified on multi-op transactions before relying on it.
* A start ledger below `oldestLedger` returns JSON-RPC `-32600` "startLedger must be within the ledger range".
* Horizon `/payments` also lists `create_account`, `account_merge`, `path_payment_*` and `invoke_host_function` records (32 of the latest 50 on testnet were `invoke_host_function`).
* Horizon errors: `type` = `https://stellar.org/horizon-errors/{not_found|bad_request}`, `title` = `Resource Missing` / `Bad Request`.

## Unknown / not yet verified

* RPC v2 methods and paging behaviour — not observed on the public testnet node; treat as unavailable.
* `getEvents` on a node without CAP-67 unified events enabled.
* CAP-67 shape for muxed destinations, `mint`/`burn`/`clawback` on issued assets, and Soroban custom tokens — fixtures needed (week 06).
* Whether failed transactions emit any asset event (Horizon lists them with `include_failed=true`).

## Week 02 status (2026-12-02)

D1–D9 fixed on branch `port/week-01-discovery`. D10 and D11 fixed as a side
effect of the account rewrite (same function, same snapshot).

| # | Fix | Guarded by |
| --- | --- | --- |
| D1 | `transferAmount` reads a bare `i128` or `{ amount, to_muxed_id }` | `horizon.test.ts`, `testnet-fixtures.test.ts` |
| D2 | `transferFilters`: `type: "contract"`, topic `[transfer, **]`; per account two filters (sender / recipient), list and SSE | `server.test.ts` |
| D3 | `formatStroops` (bigint, exact 7 decimals) | `primitives.test.ts`, fixture parity |
| D4 | Native balance and liabilities via `formatStroops` | `server.test.ts`, fixture `getLedgerEntries_account_from` |
| D5 | `RpcEvent.txHash` | fixture parity |
| D6 | `parseSep11Asset` on `topic[3]`; unknown string → event rejected, never `native` | `primitives.test.ts`, `horizon.test.ts` |
| D7 | `decodeAssetEvent` decodes all CAP-67 kinds; only `transfer` of a classic `payment` operation becomes a payment, cross-checked against the envelope destination and amount | `horizon.test.ts` |
| D8 | `operationToid`: `(ledger, transactionIndex, operationIndex + 1)` | `primitives.test.ts`, fixture parity |
| D9 | Trustlines of configured assets (`--trustline-asset`) read in the same `getLedgerEntries` call; `port_completeness.balances` = `complete` only when `numSubEntries` = signers + found trustlines; `--incomplete-accounts error` answers 501 | `server.test.ts` |
| D10 | Liabilities from account / trustline ext v1 | `server.test.ts` |
| D11 | `last_modified_ledger` from `lastModifiedLedgerSeq` (`last_modified_time` still empty) | `server.test.ts` |

Parity evidence:

* Fixture: every successful `payment` of anchor ledger 6028204 reproduced
  field-for-field (`toEqual` against Horizon minus `_links`).
* Live testnet, 2026-12-02, account `GAV5RSO5…S4LKJ`: 103 of 103 Horizon payment
  records in the window reproduced, 0 field mismatches; native balance identical.

Still open from this list: D12–D18 (root, REST vs SSE negotiation, HAL and
paging, transaction record, error classes, stream error surfacing, base URL).

New limits found while fixing:

* `include_failed=true` cannot be served from events: a failed transaction emits
  a `fee` event and no `transfer`. Needs an envelope scan via `getTransactions`
  (week 04).
* `create_account`, `account_merge`, `path_payment_*` and `invoke_host_function`
  records are not produced yet; their transfers are counted as
  `not_payment_operation` and skipped (week 06).
* Classification costs one `getTransaction` per distinct transaction hash in a
  page (cached per page). Batch via `getTransactions` by ledger range in week 04.

## Week 03 status (2026-12-02)

HAL and paging for `GET /payments` and `GET /accounts/{id}/payments`.

| # | Fix | Guarded by |
| --- | --- | --- |
| D13 | REST by default; `Accept: text/event-stream` switches to SSE. SSE starts at the latest ledger (`now` or no cursor) or after a TOID cursor. Headers are flushed at once; the poller stops when the client disconnects (both were broken: an idle stream never sent headers, and a closed client left its poller running) | `http.test.ts` |
| D14 | HAL page `_links.{self,next,prev}` + `_embedded.records`; record `_links` (`self`, `transaction`, `effects`, `succeeds`, `precedes`); account `_links`. `limit` 1–200 (default 10), `order` asc/desc, `cursor` exclusive TOID or `now` | `paging.test.ts`, `http.test.ts`, `query.test.ts` |
| D16 | Problem documents with Horizon's `type`/`title`/`status`/`detail`/`extras` and `application/problem+json`; 400 reasons identical to Horizon; `410 before_history` below the RPC window | `query.test.ts`, `http.test.ts` (compared with fixtures) |
| D18 | `publicBaseUrl` (CLI `--public-url`) is required; validated; `Host` / `X-Forwarded-Host` never used | `http.test.ts` |
| D12 | (partial) `GET /` reads `getHealth` instead of an invalid `getEvents` call | — |

How paging maps onto RPC (verified on RPC 30.0.1):

* RPC `getEvents` ignores `order: "desc"`; descending pages scan ledger windows
  backwards (1024 ledgers first for one account, 16 for the global feed,
  doubling up to 10 000).
* RPC cursors are exclusive; `cursor` and `startLedger`/`endLedger` cannot be
  combined; `limit` ≤ 10 000. A Horizon TOID cursor `H` becomes the RPC cursor
  `pad19(H − 1)-4294967294` (after every event of that operation).
* An empty RPC batch with an advanced cursor is a sparse range, not the end.
  The end is an under-full batch whose cursor reaches `latestLedger`.
* Each page has a budget of 20 `getEvents` calls. When it runs out, the page
  returns what it has and a `next` cursor at the scan position; following it
  loses nothing (tested in both orders).
* `include_failed=true` and `join` are rejected with 400 instead of ignored.

Live comparison with horizon-testnet, 2026-12-02, `--public-url` set to
Horizon's URL:

* `/accounts/{id}/payments?order=desc&limit=5`: whole body identical, links
  included.
* Three pages of 20 by following `next` in both: identical record ids.
* Problem documents for `limit=0`, `order=ASC`, `cursor=12.5`, `cursor=-1`,
  `limit=201` and a malformed account id: identical bodies and content type.
* Intended difference: `/payments?cursor=1` is `410` on Port (RPC window) and
  `200` on Horizon (full history).

Known cost: classification needs one `getTransaction` per distinct transaction
(8 in flight). The global feed `order=desc&limit=200` took about 15 s on
testnet; account feeds take 1–3 s. Batching with `getTransactions` is week 04.
Transfers with a contract on either side are skipped without a lookup.

## Week 04 status (2026-12-02): transaction lookup batching

Classifying a transfer needs its transaction envelope. Week 03 fetched every
candidate with `getTransaction`. Week 04:

* **Ledger-span sweeps.** For each ledger with two or more candidate
  transactions, one `getTransactions` call fetches exactly the
  application-order span between the first and last candidate
  (`cursor = toid(L, first, 0) − 1`, `limit = last − first + 1`, split at 200).
  Ledgers with a single candidate keep `getTransaction`: a sweep carries about
  30 KB of metadata per transaction, a single lookup about 2.7 KB.
* **Raw responses.** The SDK adapter calls `_getTransactions`, so the metadata
  of swept transactions is not decoded; only envelopes are.
* **Fallback.** A failed sweep, or a sweep that misses a hash, falls back to
  `getTransaction` for exactly the missing hashes.
* **Resolve only what the page needs.** Events of a window are resolved in
  chunks from the end the page reads from, and resolution stops once `limit`
  records are found. Before this, a 50-record account page resolved all 335
  candidates of its window.

RPC facts verified on testnet (RPC 30.0.1): `getTransactions` limit ≤ 200;
`cursor` and `startLedger` cannot be combined; the cursor is exclusive and the
returned cursor is `toid(L, a, 1)` of the last transaction.

Measured on testnet, same code paths, 2026-12-02:

| Query | Week 03 | Week 04 |
| --- | --- | --- |
| Fixed 2 000 transfer events (194 ledgers): lookups | 610 calls, 12.5 s | 186 calls (140 sweeps), 4.3 s |
| `/payments?order=desc&limit=200` | 15.2 s | 8.5 s |
| `/payments?limit=10` | 6.2 s | 1.1 s |
| `/accounts/{busy}/payments?order=desc&limit=50` | 7.1 s | 2.7 s |

Correctness: batched and unbatched resolution return identical records
(fake RPC, testnet fixture, and the live 2 000-event slice); account pages,
including an ascending page from a cursor, are still byte-identical to
horizon-testnet with links.

Not batched: a sweep spanning several ledgers. With ~12 transactions per
testnet ledger it would carry many unneeded envelopes and their metadata.

## Week 05 status (2026-12-02): account state and trustlines

Design in [ADR-003](adr/ADR-003-account-key-providers.md): providers list
subentry keys, RPC supplies every value, `numSubEntries` decides completeness.

| Piece | What it does | Guarded by |
| --- | --- | --- |
| `accounts/provider.ts` | Provider contract, static provider, union that degrades on failure, network check | `account-provider.test.ts` |
| `accounts/snapshot.ts` | Account + trustlines + pool shares + data + offers in ≤200-key calls of one ledger; retries, then 503, rather than mixing ledgers | `account-snapshot.test.ts` |
| `accounts/record.ts` | Every Horizon account field, Horizon field presence and order | `account-record.test.ts`, fixture test |
| `accounts/completeness.ts` | Signers + trustlines + data + offers + 2×pool shares = `numSubEntries` | `account-completeness.test.ts` |
| `accounts/horizon-provider.ts` | `horizon-temporary` keys; same-origin links only; offer cap | `horizon-provider.test.ts` |
| `accounts/meta-index.ts` | Keys from `getLedgers` metadata; in-memory store; gap refusal | `meta-index.test.ts` (real ledger fixture) |

RPC facts verified (RPC 30.0.1): `getLedgerEntries` takes at most 200 keys
("key count (201) exceeds maximum supported (200)"); the raw response carries
`extXdr` with the sponsoring account, which the SDK's parsed call drops.

Horizon facts verified (horizon-testnet, 2026-12-02): signers list the master
key last, even at weight 0; trustlines are ordered by asset code
case-insensitively (`BTC, ETH, LTC, mZAR, mZMW, USDC`); `sponsor` follows the
liabilities; `is_clawback_enabled`, `sequence_ledger`, `sequence_time` and
`sponsor` are omitted when unset; there is no `num_signatures` field.

Live parity, `horizon-temporary` keys + RPC values, whole body compared:

| Account | Shape | Result |
| --- | --- | --- |
| `GDAZRQ2F…` | multisig, sponsored signer, sponsored trustline | identical, complete 2/2 |
| `GDUFELVZ…` | data entries, 1 000 subentries (5 snapshot calls) | identical, complete 1000/1000 |
| `GCDY2FDY…` | sponsored trustline | identical, complete 1/1 |
| `GBGXTNSL…` | 6 trustlines with clawback, 20 offers | identical, complete 26/26 |
| `GB4MMSZ5…` | 4 trustlines, mixed alphanum4/12 | identical, complete 4/4 |
| `GATG2FX6…` | no subentries | identical, complete 0/0 |

`ledger-meta-index` alone, 41 ledgers ingested (4.5 s): 10 of 12 touched
accounts complete, 2 correctly incomplete (subentries older than the
ingestion start), no key absent from Horizon.

Fixed on the way: `is_authorized_to_maintain_liabilities` ignored the
authorized flag; the record carried a non-Horizon `num_signatures`;
`last_modified_time` was always empty (now from `getLedgers`, or listed in
`unavailable_fields` outside the RPC window).

Open: durable store and backfill for the index (week 07); pool-share
balances have no live parity sample yet (shape from the XDR and Horizon
docs); Hubble bootstrap to evaluate with Person 3.

## Roadmap week 02 status (2026-12-02, workstream 1): RPC transport and capabilities

| Piece | What it does | Guarded by |
| --- | --- | --- |
| `callUpstream` / `sdkRpcBackend` (`src/rpc.ts`) | Per-call timeout (default 10 s, CLI `--rpc-timeout`); bounded retry with doubling backoff (default 2 extra attempts, CLI `--rpc-retries`) only for methods in `READ_METHODS` and only on `timeout`/`unavailable`; cancellation through an `AbortSignal` | `transport.test.ts` |
| `UpstreamError` | Classifies failures: `timeout`, `unavailable` (socket errors, HTTP 429/5xx), `method_unavailable` (-32601), `pruned` (-32600 "must be within the ledger range: A - B", oldest ledger parsed), `rpc_error`, `malformed`, `aborted`, `unknown` | `transport.test.ts` |
| Shape checks | Every SDK answer is checked for the documented fields; a malformed answer is an error, never a partial record | `transport.test.ts` "rejects a malformed answer instead of passing it on" |
| `probeCapabilities` (`src/capabilities.ts`) | `CapabilityManifest` from getNetwork, getVersionInfo, getHealth, getLatestLedger; `unavailable` only on -32601, otherwise `unknown`; `classicEvents` is `unknown` (not probed) | `capabilities.test.ts` |
| CLI startup gate | `serve --network X` probes first; refuses to start when the node serves another passphrase; warns (and serves) when the network cannot be confirmed | `capabilities.test.ts` (`startupNetworkCheck`) |
| D12 `GET /` (`src/root.ts`) | Passphrase and protocol from getNetwork, versions from getVersionInfo, ledgers and close time from getHealth. Values equal `horizon/root` except `history_elder_ledger` (RPC window). `core_supported_protocol_version` is not reported by RPC and is listed in `port_capabilities.unavailable_fields` | `capabilities.test.ts` |

Limits: stellar-sdk 17.4 `rpc.Server` takes no per-request `AbortSignal`
(only a client-wide `timeout`), so cancellation stops the wait and further
retries; the socket ends at the SDK timeout, which the CLI sets to the same
value. A concurrency limit for upstream calls is not implemented (only the
existing per-page `mapLimit`).

## Roadmap week 03 status (2026-12-03, workstream 1): error classes and stream errors

| # | Fix | Guarded by |
| --- | --- | --- |
| — | `unsupported_endpoint` (501): every route listed under "Out of profile" in the endpoint matrix, plus account/ledger/transaction sub-collections Port does not serve, answers a problem naming the route template (`extras.endpoint`). Any non-GET/HEAD request is refused the same way with `reason: "Port is read only"`. Unknown paths stay 404 | `errors.test.ts` |
| — | `upstream_unavailable` (503): `UpstreamError` of kind timeout, unavailable, malformed, method_unavailable, aborted or unknown; `pruned` becomes Horizon's 410 `before_history` with the oldest ledger RPC reported; a JSON-RPC error against Port's own request is 500. The RPC message is not echoed | `errors.test.ts` |
| D17 | The payment stream no longer swallows errors: transient failures (timeout, unavailable) are retried at most `maxConsecutiveErrors` (5) times in a row; anything else ends the stream with an `event: error` frame carrying the problem. A cursor below `oldestLedger` is a 410 before headers | `errors.test.ts` |
| new | Silent short pages: a transfer whose transaction lookup failed was counted as `transaction_unavailable` and skipped, so a REST page or the stream could miss a payment during an RPC hiccup. Both now fail with 503 instead (ADR-002 "unknown is not empty") | `errors.test.ts` "fails a payment page whose transaction cannot be read instead of returning it short" |

`unsupported_endpoint` and `upstream_unavailable` are Port types published
under `https://stellar.org/horizon-errors/`; Horizon never sends them. The
`event: error` frame is a Port extension; Horizon closes the stream without a
body.

## Metrics hooks (2026-12-03, workstream 1)

`PortOptions.metrics` (contract `PortMetrics`, `src/contracts.ts`): every HTTP
request is reported once, on `close`, with its route template
(`routeOf`: `/accounts/{id}/payments`, `/transactions/{hash}`, out-of-profile
templates, `unmatched`), never the raw path; every RPC call is reported by
method with `ok`/`error`/`timeout` (duration includes transport retries).
`GET /metrics` serves `render()` as `text/plain; version=0.0.4`, 404 without
metrics. A throwing hook never breaks a response. Guarded by `metrics.test.ts`
with a fake; the CLI passes no implementation yet (Person 3).

## Roadmap week 04 status (2026-12-03, workstream 1): transaction record (D15)

`GET /transactions/{hash}` answers a Horizon transaction record decoded from
the raw `getTransaction` (`_getTransaction`: envelope and result XDR stay
byte-identical, metadata is not decoded).

| Field | Source | Evidence |
| --- | --- | --- |
| `id`, `hash`, `ledger`, `successful` | `txHash`, `ledger`, `status` | fixture |
| `paging_token` | TOID `(ledger, applicationOrder, 0)` | fixture (11 records) |
| `created_at` | `createdAt` (Unix seconds; string in getTransaction, number in getTransactions) | fixture |
| `source_account`, `source_account_sequence`, `max_fee`, `operation_count`, `memo_type`, `signatures`, `preconditions` | envelope XDR | fixture (v1, memo none, time bounds with and without `max_time`) |
| `fee_account` | envelope (fee source for fee bumps) | fixture (non-bump) |
| `fee_charged` | result XDR `feeCharged` (bigint) | fixture |
| `fee_meta_xdr` | **unavailable**: not in getTransaction | `port_completeness.unavailable_fields` |
| `account_muxed(_id)`, `fee_account_muxed(_id)`, `memo`, `memo_bytes`, `ledgerbounds`, `min_account_sequence*`, `extra_signers`, `fee_bump_transaction`, `inner_transaction` | envelope | synthetic only (`transactions.test.ts`), names from Horizon's protocol struct |

Unknown hash: 404 with Horizon's body plus `extras` naming the RPC window
searched, because RPC cannot tell "older than the window" from "never
existed". Undecodable XDR: 503 `upstream_unavailable` (`reason: malformed`).

## Roadmap week 04 status (2026-12-03, workstream 1): ledgers

`GET /ledgers/{sequence}` and `GET /ledgers` from raw `getLedgers`
(`_getLedgers`, request `{ startLedger, pagination: { limit } }` as captured).

| Field | Source |
| --- | --- |
| `id`, `hash`, `sequence`, `closed_at` | `hash`, `sequence`, `ledgerCloseTime` |
| `prev_hash`, `total_coins`, `fee_pool`, `base_fee_in_stroops`, `base_reserve_in_stroops`, `max_tx_set_size`, `protocol_version` | `headerXdr` (`LedgerHeaderHistoryEntry`); coins via `formatStroops` (bigint) |
| `header_xdr` | the entry's `LedgerHeader`, re-encoded (Horizon serves the header, RPC the history entry) |
| `successful_transaction_count`, `failed_transaction_count`, `operation_count` | `metadataXdr` results (fee-bump inner result decides success; operations of successful transactions) |
| `tx_set_operation_count` | operations of every envelope in the generalized transaction set (classic and parallel Soroban phases) |

Evidence: `horizon/ledger_anchor` equal byte for byte (25 successful, 2
failed, 64 / 67 operations); `horizon/ledgers_page_asc` links equal. The
header is checked against the ledger's sequence and hash before use.

Coverage: below `oldestLedger` → 410 (checked against getHealth before the
call for lists; on RPC refusal for a single ledger, so a data-lake-backed RPC
that serves older ledgers still answers); above `latestLedger` → 404; a
descending page stops at the window start and its `next` gives the 410.

Cost: every record decodes the full `LedgerCloseMeta` (~700 KB per testnet
ledger), about 30 ms; a 200-ledger page takes several seconds. Counts could
be cached per ledger (immutable) later.

## Roadmap week 04 status (2026-12-03, workstream 1): transaction list

`GET /transactions` pages `getTransactions` (raw). Paging token and cursor =
transaction TOID `(ledger, applicationOrder, 0)`, also a valid exclusive RPC
cursor. Ascending: from `oldestLedger` (no cursor) or the cursor, 200 per
call, an under-full RPC batch is the end. Descending: windows of 1, 2, 4 …
64 ledgers below the cursor, read ascending and reversed; a window cut by
the call budget is dropped and `next` points at its upper bound, so nothing
is skipped. `include_failed=true` keeps failed transactions (default: only
successful, as Horizon). Evidence: `transactions.test.ts` against
`rpc/getTransactions_anchor` + `horizon/transactions_in_ledger` (10 records,
cursors). Records list `fee_meta_xdr` as unavailable, as the single lookup.

Assumptions to verify live: getTransactions returns an under-full batch only
at the latest ledger (no sparse batches); Horizon's page links for
`include_failed=true` (Port's links carry cursor/limit/order only).

## Roadmap week 06 status (2026-12-03, workstream 1): payment-like operations (CAP-67)

`/payments` and `/accounts/{id}/payments` now list every operation Horizon
lists there. Horizon's rule (`IsPayment()`, stellar-horizon
`internal/ingest/processors/operations_processor.go`, main @ 4e13b1b):
`create_account`, `payment`, `path_payment_strict_receive`,
`path_payment_strict_send`, `account_merge`, and `invoke_host_function` when
the transaction emitted at least one Stellar Asset Contract
`transfer`/`mint`/`clawback`/`burn` event. Port (`src/payment-records.ts`):

- RPC filter: `transfer`, `mint`, `burn`, `clawback` contract events (global:
  4 topic patterns; account: 5, the RPC maximum per filter). An event only
  *locates* an operation, and only if its contract is the SAC of the SEP-11
  asset in its last topic (custom tokens are ignored).
- The record is built as Horizon's `Details()` builds it: from the envelope
  (amounts, assets, path, muxed `*_muxed`/`*_muxed_id`), the result
  (`source_amount` of strict receive = `SendAmount()`, `amount` of strict send
  = `DestAmount()`, go-stellar-sdk `xdr/path_payment_result.go`) and the
  meta (`sponsor` of a created entry; SAC events of `invoke_host_function`
  parsed with Horizon's V4 rules, `internal/ingest/contractevents/events.go`).
  `parameters[].type` uses the Go `ScVal.ArmForSwitch` names, `function` the
  Go `HostFunctionType.String()` names (go-stellar-sdk `xdr/xdr_generated.go`).
- One record per operation (events of one operation deduplicated across
  chunks and RPC pages). Amounts stay bigint (i128 two's complement).
- Account feeds apply Horizon's `Participants()`: classic = source or
  destination; `invoke_host_function` = source or an address of its SAC
  changes. An offer owner hit by a path-payment trade event is skipped.
- Not derivable or not captured, never guessed: `CreateContract`/`V2` host
  functions with SAC events (`address`/`salt` encoding not captured) and SAC
  events in meta V3 → the page fails with 501 `unsupported_record`
  (`extras.operation_id`), never returned short. A transaction that cannot be
  read still fails the page with 503.
- Without `networkPassphrase`, the page reads it from `getNetwork` (SAC ids
  depend on the network); before, testnet was assumed.

Evidence: fixture set `test/fixtures/testnet/2026-12-03` (captured
2026-12-03T09:06Z, horizon-testnet / soroban-testnet RPC window
5932045–6053004): 7 ledgers, one per type plus a payment sent by its issuer
(CAP-67 `mint`). `payment-records.test.ts`: for all 7 ledgers Port's records
`toEqual` Horizon `/ledgers/{L}/payments` (links included, 31 records: 14
payment, 10 invoke_host_function, 2 create_account, 2 account_merge, 2
path_payment_strict_send, 1 path_payment_strict_receive); for 45 account feeds
(every G participant of each ledger) Port equals Horizon except D19.

Defects found:

| Id | Defect | Status |
| --- | --- | --- |
| D19 | Account feed misses operations whose only link to the account appears in no CAP-67 event: the account is only the issuer of a minted/burned asset (`mint`/`burn` carry one address), or only the source of an `invoke_host_function` whose SAC events move other addresses' funds. Pinned in `payment-records.test.ts` (1 case in the 2026-12-03 set: ledger 6052983, `GA45545C…`). Fix needs a source/issuer index (W07 event store) | open |
| D20 | SSE `/payments` (`src/sse.ts`, Person 3) still uses `resolvePayments` + `transferFilters`: streams only `payment` records. Switch to `resolvePaymentRecords` + `paymentFilters`, pass `account`, dedupe by record id across RPC pages | open, needs `src/sse.ts` |
| — | `from_muxed`/`from_muxed_id` were never written for a muxed payment source (Horizon writes them); fixed in the new builder, no muxed fixture yet | fixed, synthetic only |

Cost: every asset event now costs a transaction lookup (SAC transfers of
contract calls are payments). Pages resolve events in adaptive chunks (2 per
wanted record, at least 8, doubling to 256) instead of fixed 64-event chunks.
ADR-001 rule 5 note: Horizon itself lists SAC movements of contract calls as
`invoke_host_function` payments, so they are classic Horizon semantics; the
extended feed stays for movements Horizon does not list (SEP-41 tokens).

## Root `_links` (2026-12-03, workstream 1)

`GET /` now carries Horizon's whole root `_links` set (23 links, Horizon's
order and templates, `include_failed` in `payments`/`operations` included),
every href from `publicBaseUrl`, plus `port_capabilities`. Out-of-profile
targets answer 501 `unsupported_endpoint`, as before. `friendbot` is omitted:
it points at a separate service and Horizon writes it only when configured.
`history_latest_ledger_closed_at` was already derived (getHealth
`latestLedgerCloseTime`); the 2026-12-03 set pins the format on one ledger
(Horizon root 6053028 `2026-12-03T09:06:27Z` = RPC getLedgers close time
`1796288787`). Evidence: `root-links.test.ts` against `horizon/root` (12-01)
and `horizon/root_latest` (12-03). Golden corpus `root` stays `mismatched`
(non-financial: `friendbot`, `port_capabilities`, and the field skews listed
in that test); its comment "root _links not produced yet" is stale (Person 2
file, outcome unchanged so not edited).

## Account payment scans: bounded time (2026-12-03, workstream 1)

Finding (Person 2 live shadow run, reproduced): `GET /accounts/{id}/payments`
for a sparse account answered 503 `upstream_unavailable` (`getEvents`
timeout) after 54–56 s, while `/payments` worked. Cause: the descending scan
doubled its window to 10 000 ledgers; RPC getEvents with the account filter
over a range holding no match scans every ledger of it. Measured live
(soroban-testnet, RPC window ~5 935 400–6 056 400, account
`GDM6KOE2…`, 2 matches in the window):

| Window (ledgers) | Recent (≤ 30 000 old) | Older (60 000–110 000 old) |
| --- | --- | --- |
| 1024 | 0.2–0.3 s | 2.1–2.6 s |
| 2048 | 0.3 s | 0.4–1.0 s |
| 4096 | 0.3–0.6 s | 0.7–2.4 s |
| 8192 | 0.9–5.7 s | 0.7 s – >10 s (error) |
| 10 000 | 0.6–4.7 s | 4.4–30.8 s |

With the 10 s per-call timeout and 2 retries, one slow window costs 30 s and
the page fails. A busy account (`GDBXA45U…`) fills the 1000-event limit in
< 1 s at any window and was never slow.

Fix (`src/paging.ts`):

- account windows are capped at 4096 ledgers (global feed: 10 000) and stop
  doubling after a call slower than 2 s;
- a page has a 15 s wall-clock budget from its first RPC call, checked
  before and raced against every getEvents call. When it runs out the page
  ends `truncated` with `next` at the last fully scanned position (a window
  cut mid-way is dropped and rescanned by the next page): no record is
  skipped (`paging.test.ts` "ends a page on its time budget with
  time_budget and resumes without loss", "answers within the budget when a
  getEvents call never returns");
- a truncated HTTP page carries `port_paging: { truncated: true, reason:
  "call_budget" | "time_budget" }` (Port extension); a complete page has no
  such field. Before, a call-budget cut was invisible in the body.

Live after the fix, same sparse account, `order=desc&limit=10`: 15.0 s, 2
records, `truncated`/`time_budget`, `next` = last record; following `next`:
15.0 s, 0 records, `truncated`, `next` moved from ledger 6 052 904 to
6 012 969. Busy account: 3.2 s, 10 records, complete.

Open: a page cut with 0 records is still an empty page; a Horizon SDK that
stops at the first empty page without reading `port_paging` stops early.
Full fix needs the W07 event store (per-account index). The deadline makes
the body depend on timing for slow scans (records are the same, only where
the page ends differs).

## Payment stream: the same records as the REST page (2026-12-06, workstream 1)

D20 closed. The event stream of `/payments` and `/accounts/{id}/payments`
used `resolvePayments` and `transferFilters` (`src/payments.ts`), so it carried
only the classic `payment` operations. Horizon lists every payment-like
operation in both feeds (`IsPayment()`, W06), and the REST page has carried
them since W06. The stream now uses `resolvePaymentRecords` and
`paymentFilters` (`src/payment-records.ts`): the same resolver and the same
filters as the page.

* An account feed applies Horizon's `Participants()` rule to the account. The
  resolver takes a set of participants now, so a feed of several accounts is
  filtered the same way a feed of one account is.
* One record per operation: the events of an operation can straddle two RPC
  batches, and a poll that reads the same batch again does not repeat the
  record (the record id is remembered for the life of the stream).
* A record whose transaction cannot be read ends the stream with the 503
  `upstream_unavailable` problem, a payment-like operation Port cannot render
  with the 501 `unsupported_record` problem: the stream is never short.
* A poll that brought nothing new waits before the next one. Before, a page of
  records already seen turned the stream into a busy loop that polled the node
  as fast as it could answer.
* The network passphrase is read from the node (`getNetwork`) when it is not
  configured: the asset contract ids depend on it.
* The transaction cache of a stream is bounded (256 entries), so a stream that
  runs for hours does not keep every transaction it ever resolved.

Evidence: `test/sse-records.test.ts` replays the capture of 2026-12-03: for the
seven ledgers (one per payment-like type) the records of the stream are the
records of Horizon `/ledgers/{L}/payments`, field by field and in order, links
included (`withPaymentLinks`). The account feed, the account merge the classic
resolver skipped, the repeated record, the unreadable transaction and the
frames of the HTTP stream are covered there too.

Frame format: the event name stays `payment` (it is the payments stream) and
the record carries the same `_links` as the REST record.

Fixed on the way: the fake RPC of the tests built its transaction hashes with
`hash().toString("hex")`, but the SDK returns bytes, not a `Buffer`, so the
hash was a comma separated list of numbers (`test/support/fake-rpc.ts`).
