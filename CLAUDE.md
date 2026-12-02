# Stellar Port

Horizon-compatible REST + SSE facade over Stellar RPC, plus a codemod for
Horizon clients. Single npm package `stellar-port`, TypeScript (strict, ESM,
NodeNext), Node >= 20.10, npm, vitest. Extracted from stellar-forge
`packages/port` (see README "History").

## Commands

- `npm ci` - install (lockfile is authoritative)
- `npm run build` - `tsc -b`, emits `dist/`
- `npm test` - vitest, offline, ~10 s, 16 files / 126 tests at extraction
- `npm run check` - typecheck + tests; run before every commit
- `npm run typecheck:tests` - test files; 20 known pre-existing errors, not a gate yet
- `npm run capture-fixtures` - live read-only testnet capture (network needed)

## Layout

- `src/server.ts` - HTTP routes, `PortClient`, `createPortServer`
- `src/rpc.ts` - `RpcBackend` seam; the only place that talks to RPC
- `src/payments.ts`, `src/paging.ts`, `src/horizon.ts` - CAP-67 events to Horizon payments, TOID paging
- `src/accounts/` - account snapshot, record, completeness, key providers (ADR-003)
- `src/amount.ts`, `src/toid.ts` - bigint money and TOIDs
- `src/hal.ts`, `src/errors.ts`, `src/query.ts`, `src/sse.ts` - Horizon envelope, problem JSON, query params, SSE frames
- `src/codemod/` - textual Horizon-to-Port rewrite
- `test/support/fake-rpc.ts` - in-memory RPC with testnet paging rules
- `test/fixtures/testnet/<date>/` - paired real Horizon/RPC responses
- `docs/endpoint-matrix.md` - claimed profile; `docs/inventory.md` - verified status and defects; `docs/adr/` - decisions

## Rules

- Source of truth: code, tests, fixtures, `docs/inventory.md`. Product roadmap
  (Shadow Mode, parity engine, scanner, exit readiness, dashboard) is not
  implemented; never describe it as working.
- Money and cursors follow ADR-002: `bigint` stroops, `formatStroops`/`parseAmount`,
  TOIDs never through `Number`, one ledger snapshot per response, unknown is
  an error or `incomplete` marker, never empty/zero.
- Port is read only. Never add a path that submits, re-submits or mirrors a
  transaction submission. Any future Shadow Mode must not duplicate submissions.
- A Horizon compatibility claim needs a real fixture. Never edit fixtures or
  expected values to make a test pass. Record gaps in `docs/inventory.md`.
- HAL links come from `publicBaseUrl`, never the Host header.
- Relative imports use the `.js` suffix. No new runtime dependency without a reason
  in the commit message.
- Never commit secrets, `.env`, keys or seeds. Fixtures use public testnet data only.

## Skills

- `horizon-parity` - verify a field or endpoint against real Horizon
- `add-horizon-endpoint` - add or extend a Horizon route end to end
- `financial-semantics-review` - review a diff for ADR-002 / read-only violations
