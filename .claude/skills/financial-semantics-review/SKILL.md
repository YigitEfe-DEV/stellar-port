---
name: financial-semantics-review
description: Review a Stellar Port diff for financial and determinism risks - floating-point money, TOID precision, mixed-ledger reads, silent empties, transaction submission, fixture tampering. Use before committing changes to src/, when reviewing a PR, or when asked to audit correctness.
---

# Financial semantics review

Run `git diff` (or the PR diff) and check every changed line against this list.
Report each hit as `path:line - rule - fix`. Report nothing else.

1. **Money is `bigint`.** Amounts, balances, limits, liabilities, fees: no
   `Number(...)`, `parseFloat`, `parseInt`, `/`, `*` on JS numbers, `toFixed`.
   Format with `formatStroops`, parse with `parseAmount` (`src/amount.ts`).
2. **TOIDs and cursors** stay `bigint` or strings (`src/toid.ts`). They exceed
   2^53. No `Number(cursor)`, no JSON number for a paging token.
3. **One snapshot.** A response reads all records at one ledger. Look for two RPC
   reads without a shared ledger check (see `readAccountSnapshot`).
4. **Unknown is not empty.** A missing source, unknown event schema, pruned
   range or failed provider yields a `PortError`, `incomplete` /
   `port_completeness`, or `unavailable_fields`. Never `[]`, `0`, `""`, or a
   default asset. `catch {}` that returns a value is a red flag.
5. **Closed classification.** Only event/operation kinds with a fixture-backed
   mapping become records (`decodeAssetEvent`, `paymentFromEvent`).
6. **Read only.** No `sendTransaction`, `submitTransaction`, or POST to Horizon
   or RPC. Retries must never wrap a submission.
7. **Determinism.** No `Date.now()`, `Math.random()`, or Map/Set iteration order
   leaking into a response body. Same RPC input, same bytes out.
8. **Links and input.** HAL links from `publicBaseUrl`, not Host. Outbound
   Horizon URLs from a provider stay same-origin (see `horizon-provider.ts`).
9. **Tests and fixtures.** Fixture files under `test/fixtures/testnet/` are not
   edited. Expected values are not changed without a cited Horizon response.
10. **Secrets.** No keys, seeds, tokens or `.env` content in code, fixtures or
    logs.

Finish with `npm run check` and state its result.
