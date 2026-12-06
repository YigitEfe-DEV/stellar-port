# Project status

Resume point for every session. One file per workstream; each workstream edits
only its own file. Status values: `done` (code + tests + evidence),
`partial`, `open`, `blocked`. Never mark `done` without a test or a recorded
live check.

| File | Workstream | Source roadmap |
| --- | --- | --- |
| [person-1.md](person-1.md) | Runtime: RPC adapters, Horizon REST/HAL, CAP-67, payments, SSE, reliability | `stellar-port-roadmap-kisi-1.md` (16 weeks) |
| [person-2.md](person-2.md) | Migration: Shadow Mode, Parity Engine, differential tests, scanner, codemod, Exit Readiness | **Roadmap file not available.** Backlog derived from roadmap 1 sections 1 and 5 |
| [person-3.md](person-3.md) | Operations: dashboard, control plane, Docker, CI/CD, observability, deployment, docs | **Roadmap file not available.** Backlog derived from roadmap 1 sections 1 and 5 |

Shared contracts: [`src/contracts.ts`](../../src/contracts.ts). Change them
only with the other workstreams' tests passing.

## Gates (run before every commit)

```bash
npm ci && npm run check && npm run build
```

## Known global debt

- `npm run typecheck:tests`: 6 type errors in older test files (XDR union casts in `test/support/ledger.ts`, `meta-index.test.ts`; not a gate). Was 20 at extraction.
- Person 2 and Person 3 roadmaps are missing; add them to `docs/roadmaps/` to replace the derived backlogs. Person 1: [`docs/roadmaps/person-1.md`](../roadmaps/person-1.md).

## Last integration (2026-12-03, round 2)

Round 1 and round 2 branches of all three workstreams merged into `main`.
Gates: 39 test files, 364 tests, build clean, `typecheck:tests` 7 known
errors. Repository made public on GitHub the same day.

Round 2 delivered: W06 payment-like records in `/payments` and account feeds
(fixture set `test/fixtures/testnet/2026-12-03`, equal to Horizon for 7
ledgers), Horizon root `_links`, time-bounded account scans with
`port_paging.truncated`, SSE heartbeat / stream limit / `_links` / graceful
drain / `--log-level`, SSE parity harness (`parity-sse`), report case lists,
codemod `--target rpc`, live testnet Shadow Mode run (see person-2.md).

## Round 3 (2026-12-06, workstream 1)

D20: the payment event stream carries the same records as the REST page, the
payment-like operations Horizon lists and not only the classic ones. The 7
captured ledgers of `test/fixtures/testnet/2026-12-03` replayed through the
stream equal Horizon `/ledgers/{L}/payments` record by record
(`test/sse-records.test.ts`). Gates: 40 test files, 376 tests, build clean,
`typecheck:tests` 6 known errors.

## Next unblocked work

1. Person 1: W07 durable event store (unblocks D19 issuer/invoker account
   feeds and non-empty truncated pages); `/accounts/{id}/transactions`,
   `/ledgers/{seq}/transactions`, `/ledgers/{seq}/payments` (still 501).
2. Person 2: refresh `ENDPOINT_SUPPORT` in `src/migration/scan/rules.ts` from
   the current endpoint matrix; live `/payments` parity re-run after W06.
3. Person 3: first `docker compose up` on a host with Compose; calibrate
   `--max-streams` and alert thresholds on pilot hardware.
