# Contributing to Stellar Port

This repository is small and opinionated, and the opinions come from the
protocol documents and from what Horizon actually returns.

## What a change has to look like

* **A protocol claim needs a citation.** When a change touches the behaviour of
  Stellar, say where it comes from: a CAP, a SEP, the XDR definition, the Horizon
  or RPC source, or a captured fixture. A claim that cannot be traced is a bug
  waiting to happen.
* **A Horizon compatibility claim needs evidence.** Compare against a real Horizon
  response (see `test/fixtures/testnet/` and `npm run capture-fixtures`). Record
  differences in `docs/inventory.md` instead of hiding them.
* **A behaviour needs a test.** A new function comes with a test that fails
  without it. Never edit a fixture or an expected value to make a test pass.
* **Money is exact.** Amounts are integer stroops and are formatted with the
  helpers in `src/amount.ts`. No floating point. See
  [ADR-002](docs/adr/ADR-002-deterministic-financial-semantics.md).
* **Read only.** The bridge never submits a transaction on its own.

## Getting set up

Node.js 20.10 or newer and npm.

```bash
npm ci
npm run build
npm test
```

`npm run check` runs the type check and the tests together. The test files are
not yet type clean; `npm run typecheck:tests` shows the remaining errors.

## Style

TypeScript with strict mode, ES modules, `.js` suffixes on relative imports.
Formatting is not enforced by a tool yet; match the surrounding code.

## Reporting a problem

The most valuable report is a Horizon response that the bridge does not
reproduce. Include the endpoint, the Horizon response, and the bridge response.
