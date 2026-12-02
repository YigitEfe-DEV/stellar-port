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

- `npm run typecheck:tests`: 20 pre-existing type errors in test files (not a gate).
- Person 2 and Person 3 roadmaps must be added to `docs/roadmaps/` to replace the derived backlogs.
