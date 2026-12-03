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

- `npm run typecheck:tests`: 7 type errors in older test files (XDR union casts in `test/support/ledger.ts`, `meta-index.test.ts`; not a gate). Was 20 at extraction.
- Person 2 and Person 3 roadmaps are missing; add them to `docs/roadmaps/` to replace the derived backlogs. Person 1: [`docs/roadmaps/person-1.md`](../roadmaps/person-1.md).

## Last integration (2026-12-03)

Branches `ws/person-1`, `ws/person-2`, `ws/person-3` merged into `main`.
Gates: 33 test files, 284 tests, build clean, `npm audit --omit=dev` 0
vulnerabilities. Golden corpus (17 captures): 8 equivalent, 6 unknown,
3 mismatched; the 3 financial mismatches are 2 capture-skew fields on the
account record and `fee_meta_xdr`. Live testnet results: see person-1.md.

## Next unblocked work

1. Person 1: W06 CAP-67 normalization so `/payments` includes `invoke_host_function`, `create_account`, `path_payment_*`, `account_merge` (live gap above); root `_links`.
2. Person 2: live Shadow Mode run against testnet; SSE parity harness; contract additions (`ParityReport.cases`, `truncatedMismatches`).
3. Person 3: first `docker compose up` on a host with Compose; SSE heartbeat and graceful drain requests to Person 1.
