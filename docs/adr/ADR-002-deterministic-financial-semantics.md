# ADR-002 — Deterministic financial semantics

* Status: accepted (week 01)
* Date: 2026-12-02
* Owner: Person 1 (core backend)

## Context

The week 01 inventory found that the current bridge reports amounts and balances
in stroops where Horizon reports 7-decimal strings (off by 10^7), drops real
transfers because it misreads the CAP-67 value, labels issued assets as native,
and presents an account without trustlines as complete
([inventory.md](../inventory.md) D1–D9). Each of these returns a plausible but wrong
financial answer. For a wallet that is worse than an error.

## Decision

1. **No floating point for money.** Amounts, balances, limits, liabilities and fees
   are `bigint` internally and formatted to Horizon's fixed 7-decimal string by one
   shared function. `Number` and `parseFloat` are banned on these paths (lint rule
   and test).
2. **Cursors and TOIDs are opaque strings or `bigint`.** They never pass through JS
   `Number` (TOIDs exceed 2^53).
3. **One snapshot per response.** Every record in a response is read at a single
   known ledger (`as_of_ledger`). Data from different ledgers is never silently
   combined; if the sources disagree on ledger, the request fails or is retried.
4. **Unknown is not empty.** Missing coverage, an unknown event schema, or an
   incomplete enumeration produces an explicit error or an `incomplete` marker. It
   never produces an empty list, a zero, or a default asset.
5. **Classification is closed.** Only event and operation types with a documented,
   fixture-backed mapping become records. Anything else is counted in a
   quarantine metric and logged with its provenance.
6. **Provenance on every derived record.** Each payment/movement keeps the source
   event id, contract id, transaction hash and ledger, so Person 2's oracle can
   trace any mismatch.
7. **Mappings are proven on real fixtures.** A field mapping is accepted only with a
   paired Horizon/RPC fixture captured from a live network, recorded with network,
   versions and capture date (`scripts/capture-fixtures.mjs`). Synthetic fixtures
   may test edge cases but cannot be the only evidence for a mapping.
8. **Read paths are deterministic.** Given the same RPC responses, Port returns
   byte-identical bodies (stable key order, no wall-clock fields except those
   copied from the ledger).

## Consequences

* D1–D9 are P0 fixes before any new endpoint (week 02–04).
* A shared `amount.ts` (format/parse, i64/i128) and `toid.ts` (encode/decode) are the
  first modules written; every route uses them.
* Some responses become errors where they used to "work"; this is intended and is
  documented in the endpoint matrix.
* Determinism makes golden-file tests and shadow comparisons possible.

## Addendum (week 02): incomplete accounts

`GET /accounts/{id}` defaults to answering `200` with
`port_completeness.balances = "incomplete"` instead of an error. Reason: the
most common legacy use of the endpoint is `loadAccount` for the sequence
number, which an error would break, while the balance list stays explicitly
marked. Operators who prefer failing closed set `--incomplete-accounts error`
(HTTP 501). The trade-off is reviewed at Gate B with pilot feedback.
