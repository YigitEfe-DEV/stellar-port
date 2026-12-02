# Person 1 — Runtime status

Roadmap: `stellar-port-roadmap-kisi-1.md`. Note: the repository's own
"week NN" labels in `docs/inventory.md` do not match roadmap weeks one to one
(repository week 04 was transaction batching, not the ledger/transaction API).

| Roadmap week | Item | Status | Evidence / gap |
| --- | --- | --- | --- |
| W01 | Inventory, endpoint matrix, ADR-001/002, fixtures, CI | done | `docs/inventory.md`, `docs/endpoint-matrix.md`, `docs/adr/`, `test/fixtures/testnet/2026-12-01/` |
| W02 | RPC transport: timeout, bounded retry (reads only), cancellation | open | only the Horizon key provider has a timeout |
| W02 | Capability manifest (network, methods, retention) | open | `CapabilityManifest` contract in `src/contracts.ts` |
| W02 | `GET /` from `getNetwork`/`getVersionInfo` (D12) | partial | reads `getHealth`; protocol hard-coded 30 |
| W02 | Tests: network mismatch, timeout, unavailable method, malformed response | open | |
| W03 | HAL, paging, cursor validation, base URL (D13, D14, D16, D18) | done | `http.test.ts`, `paging.test.ts`, `query.test.ts` |
| W03 | `unsupported_endpoint`, `upstream_unavailable` problems | open | matrix row "Errors" |
| W03 | Stream errors surface (D17) | open | `src/sse.ts` |
| W03 | JSON Schema / OpenAPI, profile manifest | open | |
| W04 | `GET /transactions/{hash}` as Horizon record (D15) | open | returns raw RPC object |
| W04 | `GET /transactions`, `GET /ledgers`, `GET /ledgers/{seq}` | open | |
| W04 | Transaction lookup batching (`getTransactions`) | done | `batching.test.ts`, inventory "Week 04" |
| W05 | Account snapshot, providers, completeness | done | ADR-003, `account-*.test.ts`, live parity 6 accounts |
| W06 | CAP-67 normalization beyond `payment` (create_account, path payments, mint/burn/clawback feed) | open | |
| W07 | Durable event store (PostgreSQL), backfill | open | |
| W08 | Payments REST + extended `/port/movements` | partial | payments done; movements open |
| W09–W10 | SSE engine: heartbeat, Last-Event-ID, backpressure, fault injection | open | |
| W11 | `POST /transactions` behind flag | open | |
| W12–W16 | Shadow hooks, hardening, pilot, exit hooks, release | open | |
