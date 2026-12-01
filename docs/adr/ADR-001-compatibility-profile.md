# ADR-001 — A bounded compatibility profile, not a Horizon clone

* Status: accepted (week 01)
* Date: 2026-12-02
* Owner: Person 1 (core backend)

## Context

Horizon is approaching end of life; Stellar RPC is the replacement and does not
speak the Horizon protocol. Horizon has dozens of endpoints, many of which depend
on a full-history relational index (offers, trades, effects, liquidity pools,
claimable balances, asset stats). Stellar RPC keeps about 7 days of history
(120 960 ledgers on testnet, 2026-12-01) and can only look up ledger entries by
known key.

A team of three has 16 weeks. Rebuilding Horizon's index would consume the whole
budget and compete with Horizon itself and with the Portfolio APIs.

## Decision

1. Port implements one named profile: **Payments / Wallet**. The endpoints, fields
   and query parameters are listed in [`endpoint-matrix.md`](../endpoint-matrix.md);
   that file is the contract.
2. Every endpoint outside the profile returns a documented `unsupported_endpoint`
   error. It never returns `200` with an empty or partial body.
3. Each row carries a status (`supported`, `partial`, `experimental`,
   `unsupported`, `planned`). A row is `supported` only after it passes paired
   Horizon/RPC fixtures and Person 2's independent parity check.
4. `GET /` exposes the profile and its coverage window in a `port_capabilities`
   extension so a client can detect what it is talking to.
5. Classic Horizon `/payments` keeps classic semantics. CAP-67 movements that have
   no classic Horizon equivalent (SAC transfers from contracts, Soroban tokens,
   mint/burn) go to a separate opt-in feed (`/port/movements`). The two are never
   silently merged.
6. History beyond the RPC window is served only through an explicitly configured,
   verified history provider. Without one, requests outside the window fail with
   a coverage error.
7. The runtime never proxies to a real Horizon in its normal data path. Horizon is
   allowed only as a test oracle or as an explicitly flagged temporary source.

## Consequences

* Applications that use offers, trades or effects cannot migrate with Port; they
  learn this from a clear error, not from wrong data.
* The codemod and Exit Plan (Person 2) can rely on a fixed, machine-readable list of
  supported calls.
* New endpoints are added only when P0 is green (roadmap §2 priority rule).
* The `history_elder_ledger` reported by Port differs from Horizon by design.

## Rejected alternatives

* **Full Horizon clone on top of a new indexer.** Out of budget; duplicates Horizon.
* **Transparent proxy to Horizon with RPC fallback.** Keeps the dependency Port is
  meant to remove and hides divergence.
* **Best-effort empty responses for unsupported routes.** Indistinguishable from
  "no data" and dangerous for wallets.
