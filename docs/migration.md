# Migration tooling

Tools that measure and plan a move from Horizon to Stellar RPC, with or
without Port in between. Source: `src/migration/`. Reports are plain JSON with
a `schema` tag (`src/contracts.ts`), written as canonical JSON (sorted keys).
Every command takes `--generated-at <iso>` to pin the report time, so the same
input gives the same bytes.

| Command | Output | Exit code |
| --- | --- | --- |
| `stellar-port parity <expected.json> <actual.json>` | `stellar-port/parity@1` | 0 equivalent, 1 mismatched, 2 unknown |
| `stellar-port parity-sse --reference <url> --candidate <url> --path <p> [--cursor c] [--max-events n] [--timeout ms]` | `stellar-port/parity@1` | 0 equivalent, 1 mismatched, 2 unknown |
| `stellar-port shadow --primary <url> --port-url <url> --listen <port>` | proxy; `--report <file>` on SIGINT/SIGTERM | — |
| `stellar-port scan <dir> [--out file]` | `stellar-port/scan@1` | 0 |
| `stellar-port readiness --scan f [--parity f]` | `stellar-port/readiness@1` | 0 ready, 1 blocked, 2 unknown |

## Parity Engine (`src/migration/parity/`)

A deterministic comparator of two Horizon-shaped responses: the reference
(Horizon) and the candidate (Port).

**Independence.** The engine does not import the runtime modules it checks
(`horizon.ts`, `payments.ts`, `paging.ts`, `hal.ts`, `amount.ts`, `toid.ts`,
`server.ts`, `rpc.ts`, `accounts/*`), directly or transitively, and no npm
package. It re-states the few rules it needs (7-decimal amount parsing, strkey
shape). `test/migration/parity-boundary.test.ts` enforces this.

**Normalization rules.**

1. `_links.*.href`: scheme and host removed, query parameters sorted; only path
   and query are compared. Templated hrefs are compared as text.
2. Candidate-only keys starting with `port_` (e.g. `port_completeness`) are
   ignored. Any other key present on one side only is a `field_mismatch`; the
   absent side is reported as `"(absent)"`.
3. Arrays whose elements all have a string `id` (else `paging_token`) are
   matched by that key: `missing_record`, `extra_record` (also duplicates), and
   `pagination_mismatch` when the common records are in a different order.
   Every other array (balances, signers, ...) is ordering-sensitive and compared
   index by index.
4. `_links.self/next/prev` of a page that differ are `pagination_mismatch`.
5. Amount fields (`amount`, `balance`, `starting_balance`, `source_amount`,
   `limit`, liabilities, ...) are equal only as identical strings. A
   difference is `incorrect_amount`, reported with exact stroops (bigint). A
   JSON number is never an amount. No floats anywhere.
6. Errors (status >= 400) compare `type`, `title`, `status` and
   `extras.invalid_field`; `detail` and `extras.reason` are free text.
   Different statuses give one `status_mismatch` and bodies are not diffed.
7. Object key order is not compared.
8. Optional ignore patterns (`/_embedded/records/*/created_at`) exist for
   documented, non-semantic differences only (e.g. capture time skew).

**Financial flag.** `true` for amounts, balances, `asset_*`, `from`/`to`,
`funder`/`account`/`into`/`account_id`/`source_account`/`sponsor`, hashes,
`fee_*`/`max_fee`, sequences, `successful`, `balances[]` entries, any field
ending `_hash`/`_account`, any strkey value, and every missing or extra record.

**Report extensions (optional, after v1).** `cases[]` lists every compared
case as `{endpoint, request, outcome, reason?}` (sorted; `reason` on unknown
cases). `truncatedMismatches` and `truncatedCases` count the details an
in-memory cap dropped (Shadow Mode: 10 000 each); totals stay exact. Readers
must treat an absent field as "not reported", not as zero.

**Unknown is not success.** A case is `unknown` when a side is missing, a body
is not JSON, the reference answered 5xx, the candidate declares it cannot
answer (501, `unsupported_endpoint`, `not_implemented`, `before_history`) or
the caller marks it (fixture gap, candidate timeout). Unknown cases count in
`totals.compared` and `totals.unknown`, never in `equivalent`.

## Golden corpus

`loadHorizonCorpus(dir)` reads every `horizon/*.json` capture of a fixture set
(read only); `runCorpus` replays the GET captures against a candidate and
compares. `test/migration/golden-corpus.test.ts` runs it against an in-process
Port backed by `test/support/fixture-rpc.ts`, an RpcBackend answered only from
the captured RPC responses. Pages that need ledgers the RPC fixture does not
hold are marked unknown. Results: [status/person-2.md](status/person-2.md).

## SSE parity harness (`src/migration/parity/sse.ts`)

Reads the same stream (`/payments`, `/accounts/{id}/payments`) from the
reference and the candidate, from the same `cursor`, until `--max-events`
record frames (default 50) or `--timeout` ms (default 30 000). GET only. An
early close is followed by a reconnect with `Last-Event-ID` (at most
`--max-reconnects`, default 3), as an EventSource does.

- Record frames have an `id` and a JSON object `data`; Horizon's `open`/`hello`
  frame, comments and `retry:` are ignored; `event: error` frames are recorded
  as stream errors (stderr summary).
- Stream case (request = the stream request): a candidate id seen twice is
  `extra_record` (duplicate, e.g. a replay after reconnect); candidate ids not
  strictly ascending (TOIDs compared as bigint) are `pagination_mismatch`;
  inside the compared window a reference id the candidate lacks is
  `missing_record` (gap), a surplus candidate id is `extra_record`.
- Compared window: up to the smaller of the two last ids, so the side that
  stopped earlier is not blamed. Ids past it are `unknown` cases ("outside
  compared window"). Reference-side duplicates are deduplicated, not counted.
- Every id on both sides is an event case (`<stream request>#id=<id>`),
  compared with the Parity Engine rules above.
- Reference non-200 or no answer, candidate no answer, or no events on either
  side: the stream case is `unknown`. Candidate non-200: `status_mismatch`.

Offline tests: `test/migration/sse-parity.test.ts` (two local fake SSE
servers: reconnect, duplicate, gap, order, amount, timeout, status).

## Shadow Mode (`src/migration/shadow/`)

A reverse proxy in front of the primary (Horizon). Guarantees, each tested in
`test/migration/shadow.test.ts`:

1. Clients always receive the primary's response, streamed unchanged.
2. Only GET and HEAD are mirrored to Port. Every other method,
   `POST /transactions` included, is forwarded to the primary exactly once and
   never sent to Port. Nothing is retried, so a submission is never duplicated.
3. Mirroring starts after the client response ended, through a bounded queue
   (default 256 waiting or running, 4 concurrent). A full queue drops the
   comparison and counts it in `stats.dropped`.
4. Port errors and timeouts (default 10 s) never affect the client; they become
   `unknown` comparisons and `stats.candidateErrors`.
5. `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie` and
   `X-Api-Key` are redacted in logs and not sent to Port.
6. Event streams are proxied but not mirrored. Bodies above 5 MiB are not compared.
7. Report totals are exact; at most 10 000 mismatch details are kept in memory.

Run it on testnet only. Point clients at the proxy; send submissions directly to
RPC when you can.

## Dependency scanner (`src/migration/scan/`)

Walks a JS/TS tree (skips `node_modules`, `dist`, `build`, `coverage`, `.git`,
`.next`, `out`, `.d.ts`) and finds `Horizon.Server`, `.loadAccount(`,
`.payments()` (and `.forAccount/.forLedger/.forTransaction`), `.accounts()`,
`.transactions()`, `.ledgers()`, `.operations()`, `.effects()`, `.offers()`,
`.trades()`, paths, order book, fee stats, `.stream(`, `.submitTransaction(`
and literal Horizon URLs. Each finding gets the endpoint, Port support from a
typed copy of [endpoint-matrix.md](endpoint-matrix.md) (`ENDPOINT_SUPPORT`,
update both together), its matrix row (`matrix`), the 1-based `column` and the
RPC-native replacement. Textual: it can
over-report unrelated `.payments()` calls and miss dynamic ones.

## Codemod RPC-native target (`src/codemod/index.ts`)

`migrateSource(source)` keeps the Port target (Horizon client to `PortClient`).
`migrateSource(source, { target: "rpc" })` rewrites only same-shape cases:
`Horizon.Server` to `rpc.Server`, the testnet Horizon URL literal in
`new rpc.Server(...)` to `https://soroban-testnet.stellar.org`, `.loadAccount(`
to `.getAccount(` (returns id and sequence only), and the SDK import (`rpc`
added, `Horizon` dropped when unused). Every other scanner finding
(`.payments()`, `.stream(`, `.submitTransaction(`, Horizon URLs, other server
URLs) is left unchanged and returned as a `manual` change with its line and
RPC-native replacement. Submissions and streams are never rewritten. The
`stellar-port codemod` command does not expose `--target` yet.

## Exit Readiness (`src/migration/readiness/`)

From a ScanReport and optionally a ParityReport. Checks (sorted by id):

| Check | pass | fail | unknown |
| --- | --- | --- | --- |
| `scan_coverage` | files scanned | — | no files |
| `endpoint_support` | only partial/supported | unsupported or planned used | unknown support |
| `rpc_native_coverage` | every usage has a replacement | a usage has none | — |
| `submission_path` | no submission sites | — | submission sites exist (route must be reviewed) |
| `parity_threshold` | equivalent >= 99.9 % of comparable | below | no report / nothing comparable |
| `financial_mismatches` | 0 | > 0 | no report |
| `parity_unknown_share` | unknown <= 5 % of compared | — | above, or no report |

Verdict: `blocked` if any check fails, else `unknown` if any is unknown, else
`ready`. Thresholds are integer fractions (`MIN_PARITY`, `MAX_UNKNOWN`,
`MAX_FINANCIAL_MISMATCHES`) and are compared exactly.
