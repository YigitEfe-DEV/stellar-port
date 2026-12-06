# Stellar Port

**The verified migration layer from Horizon to RPC.**
Drop-in today. RPC-native tomorrow.

Horizon is being retired and Stellar RPC does not speak the Horizon protocol.
Stellar Port sits in between: it serves Horizon-shaped responses built from
Stellar RPC, so an application can move off Horizon without rewriting every
call on day one, and it checks its answers against real Horizon responses.

> **Status: pre-alpha, do not use with real funds.** Payments (successful
> `payment` operations, with HAL links and paging) and account documents match
> Horizon on testnet, but most record types and history beyond the RPC
> retention window are missing. RPC cannot list trustlines: enable an account
> key provider (`--account-keys-horizon <url>`, `--account-keys-meta-index`) and
> read `port_completeness` on account responses
> ([ADR-003](docs/adr/ADR-003-account-key-providers.md)).
> [docs/inventory.md](docs/inventory.md) lists what is verified and what is open,
> [docs/endpoint-matrix.md](docs/endpoint-matrix.md) the supported profile, and
> [docs/adr/](docs/adr/) the design decisions.

## What works today

| Endpoint | Notes |
| --- | --- |
| `GET /` | Root document from `getHealth`; `history_elder_ledger` is the RPC window, not Horizon's |
| `GET /payments`, `GET /accounts/{id}/payments` | From CAP-67 unified asset events; HAL links, Horizon paging, `Accept: text/event-stream` for SSE (the stream carries the same records as the page) |
| `GET /accounts/{id}` | Full Horizon account record from one ledger snapshot, with `port_completeness` |
| `GET /transactions/{hash}` | Transaction lookup |

Plus:

* **The codemod.** `migrateSource` rewrites the import and the client of a
  Horizon application. It is textual on purpose, so the result is easy to review.
* **The seam.** The RPC surface the bridge needs is a small interface
  (`RpcBackend`), so a test can replace it.
* **Deterministic money.** Amounts are `bigint` stroops formatted to Horizon's
  7-decimal strings, never floating point
  ([ADR-002](docs/adr/ADR-002-deterministic-financial-semantics.md)).
* **Read only.** Port never submits a transaction.

## Where it is going

Not implemented yet, and not claimed: RPC-backed adapters for the remaining
Horizon resources, a Shadow Mode that mirrors live traffic, a differential
parity engine, a migration scanner, an exit-readiness report and a migration
dashboard. The endpoint matrix and the inventory track what is real.

## Example

```ts
import { rpc } from "@stellar/stellar-sdk";
import { PortClient, createPortServer, sdkRpcBackend } from "stellar-port";

const client = new PortClient(sdkRpcBackend(new rpc.Server("https://soroban-testnet.stellar.org")));
// Every HAL link is built from publicBaseUrl, never from the Host header.
createPortServer(client, { publicBaseUrl: "http://localhost:3000" }).listen(3000);
```

## The command line

```bash
# serve the Horizon compatible API
stellar-port serve --rpc https://soroban-testnet.stellar.org --port 3000 \
  --public-url https://port.example.com

# migrate a source file from the Horizon client
stellar-port codemod src/horizon-client.ts --write
```

`sf-port` remains as an alias of `stellar-port`.

## Development

Node.js 20.10 or newer and npm.

```bash
npm ci
npm run build
npm test
```

The tests run offline against fake RPC backends and testnet fixtures captured
on 2026-12-01 (`test/fixtures/testnet/`). `npm run capture-fixtures` records a
new set from the public testnet with read-only requests. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## What it does not do

It is not a complete Horizon replacement. Endpoints that need a view RPC cannot
serve cheaply, such as a global asset list, are not implemented.

## History

Stellar Port started as `packages/port` in the stellar-forge repository. Its
history was carried over into this repository with the paths moved to the root,
so commit hashes differ from the Forge ones. Documents written before the move
(the week 01 to week 05 notes in `docs/`) still refer to `packages/port` and to
Forge commits.

## License

MIT
