---
name: add-horizon-endpoint
description: Add or extend a Horizon-compatible route in Stellar Port (REST or SSE), from the endpoint matrix through RpcBackend, routing, HAL, errors and tests. Use when implementing a new Horizon endpoint, query parameter, or record type.
---

# Add a Horizon endpoint

Work in this order. Each step has a test before the next.

1. **Matrix first.** Read the row in `docs/endpoint-matrix.md` (RPC methods,
   Horizon fields, mapping, errors, evidence). No row: add one with status
   `planned` and get the mapping agreed before coding.
2. **RPC seam.** If a new RPC method is needed, add it to `RpcBackend` in
   `src/rpc.ts`, implement it in `sdkRpcBackend`, and add it to
   `test/support/fake-rpc.ts` with the paging rules observed on testnet.
   Nothing else may call RPC or `fetch` directly (the Horizon key provider is
   the documented exception, ADR-003).
3. **Domain mapping.** Pure function from RPC data to the Horizon record, in its
   own module. Money via `src/amount.ts`, ids/cursors via `src/toid.ts`, assets
   via `src/asset.ts`. Read every record of one response at one ledger.
4. **Route.** Add the path in `handle()` in `src/server.ts`. Parse params with
   `src/query.ts` (`parsePageQuery`, reject unsupported params explicitly).
   Lists use `page()` from `src/hal.ts`; links come from `base`
   (`publicBaseUrl`). Errors are `PortError` from `src/errors.ts`
   (problem JSON, Horizon `type` URLs). SSE: honour `Accept: text/event-stream`,
   frames via `src/sse.ts`.
5. **Export** new public API from `src/index.ts` if a client needs it.
6. **Tests.** Unit tests on the mapping, an HTTP test in `test/http.test.ts` or
   `test/server.test.ts`, and a fixture comparison (skill `horizon-parity`).
7. **Docs.** Update the matrix status and `docs/inventory.md`. Update README
   "What works today" only for what tests prove.
8. **Gate.** `npm run check`.

## Out of scope

- `POST /transactions` or any submission path: Port is read only. Any change
  here needs an ADR and must guarantee one submission per client request.
- Endpoints RPC cannot serve cheaply: return an explicit problem, never a
  fake empty list. The matrix plans an `unsupported_endpoint` problem type; it
  does not exist in `src/errors.ts` yet, so adding it is its own change.
