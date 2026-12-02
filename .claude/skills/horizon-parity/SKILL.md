---
name: horizon-parity
description: Verify that a Stellar Port response matches real Horizon for an endpoint or field, using captured testnet fixtures. Use when claiming Horizon compatibility, fixing a parity defect, changing a response shape, or updating docs/endpoint-matrix.md or docs/inventory.md status.
---

# Horizon parity check

A field is compatible only when a real Horizon response proves it. Synthetic
data may test edge cases but is never the only evidence (ADR-002 rule 7).

## Steps

1. **Find the evidence.** Look in `test/fixtures/testnet/<date>/horizon/` and
   `.../rpc/` for a paired capture of the same ledger/account/transaction.
   `manifest.json` records network, versions and the anchor ids.
2. **No fixture?** Extend `scripts/capture-fixtures.mjs` with read-only requests
   (GET on Horizon, read JSON-RPC methods only: never `sendTransaction`), then
   run `npm run capture-fixtures` into a new dated directory. Do not overwrite
   an existing dated set. Ask the user before running it: it needs network.
3. **Write the comparison test** in `test/testnet-fixtures.test.ts` (or a new
   `*.test.ts`): build Port's output from the RPC fixture, compare to the Horizon
   fixture. Prefer whole-body `toEqual` over picking fields; field order matters
   for account records.
4. **Run** `npm test`. A mismatch is a finding, not a test to loosen. Fix the
   mapping or record the difference.
5. **Record status.**
   - `docs/endpoint-matrix.md`: move a row only as far as the evidence goes
     (`planned` -> `experimental` -> `partial` -> `supported`).
   - `docs/inventory.md`: add a dated entry with what was verified, the RPC and
     Horizon versions, and what stays open. Name defects `D<n>` and cite the test.
6. **Known, by-design differences** (e.g. `history_elder_ledger` is the RPC
   window) go in the matrix "Known incompatibility" row, not silently in code.

## Never

- Edit a captured fixture or an expected value to turn a test green.
- Mark a row `supported` from synthetic events alone.
- Fill a field Horizon has with a guess; return it in `unavailable_fields` or
  as an error instead.
