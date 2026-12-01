# ADR-003 — Account subentry keys come from providers, values from RPC

* Status: accepted (week 05), provider choice to be confirmed with Person 3
* Date: 2026-12-02
* Owner: Person 1 (core backend)

## Context

`GET /accounts/{id}` must list every balance. Stellar RPC reads a ledger entry
only by its key (`getLedgerEntries`, at most 200 keys per call) and cannot list
the trustlines, data entries, offers or pool-share trustlines of an account.
The week 02 workaround probed a fixed list of assets and marked the rest
incomplete.

## Decision

1. An `AccountDataProvider` supplies **keys only**. Every value (balances,
   limits, liabilities, flags, sponsors, data values) is read from RPC, in calls
   that all report the same ledger (ADR-002 §3).
2. Completeness is decided by the account's own `numSubEntries`: extra signers +
   trustlines + data entries + offers + 2 per pool-share trustline (CAP-38). A
   provider's claim is never trusted. A stale or partial provider can turn an
   answer `incomplete`; it cannot make a number wrong or a list falsely complete.
3. Providers shipped, combinable, each named in `port_completeness.providers`:

| Provider | Source | Strength | Limit |
| --- | --- | --- | --- |
| `static` | `--trustline-asset` list | No dependency | Only the configured assets |
| `horizon-temporary` | A Horizon instance (`--account-keys-horizon`) | Complete today; live parity on six testnet accounts | Depends on Horizon, which is being retired. Allowed only as an explicitly flagged migration source (ADR-001 §7) |
| `ledger-meta-index` | `getLedgers` metadata (`--account-keys-meta-index`) | Horizon-independent; sees every subentry touched since ingestion began | Subentries untouched since then are unknown until touched; history limited to RPC retention (~7 days on testnet) |

4. Recommended pilot configuration: `horizon-temporary` + `ledger-meta-index`.
   The index takes over as Horizon goes away; accounts it has not fully seen are
   reported `incomplete`, not wrong.

## Options considered and not shipped

* **Hubble / BigQuery snapshot.** Full history and a trustline table, but a
  batch export with hours of lag and a cloud billing dependency. Could seed the
  metadata index once (bootstrap). Not evaluated live; candidate with Person 3.
* **Portfolio APIs.** Named by the Stellar docs as Horizon's companion; their
  account/trustline coverage and access terms were not verified here. Re-check
  at Gate D (roadmap week 16).
* **Full-history indexer of our own.** Out of the 16-week scope (ADR-001).

## Consequences

* Without any provider, Port still answers: the native balance is complete only
  when the account has no subentries; otherwise the answer is marked.
* The metadata index needs a durable store and a backfill strategy (week 07).
* `incompleteAccounts: "error"` (501) remains available for operators who prefer
  failing closed.
