# @stellar-forge/port

A **Horizon compatible facade over Stellar RPC**. Horizon is being retired and the
two protocols do not match, so this is the piece in between for an application that
has to move.

> **Status: pre-alpha, do not use with real funds.** Payments (successful `payment`
> operations, with HAL links and paging) and account balances now match Horizon
> on testnet, but most record types and history beyond the RPC window are
> missing. RPC cannot list trustlines: enable an account key provider
> (`--account-keys-horizon <url>`, `--account-keys-meta-index`) and read
> `port_completeness` on account responses ([ADR-003](docs/adr/ADR-003-account-key-providers.md)). See [docs/inventory.md](docs/inventory.md) for the defect list,
> [docs/endpoint-matrix.md](docs/endpoint-matrix.md) for the supported profile and
> [docs/adr/](docs/adr/) for the design decisions.

## What it does

* **The endpoints.** The root document, the account document, the payments of an
  account and a transaction, in the Horizon response shapes.
* **The payment feed.** Built from the unified asset events of CAP-67 and
  republished as the server sent events stream that Horizon served.
* **The codemod.** `migrateSource` rewrites the import and the client of a Horizon
  application. It is textual on purpose, so the result is easy to review.
* **The seam.** The RPC surface the bridge needs is a small interface, so a test can
  replace it.

## Example

```
import { rpc } from "@stellar/stellar-sdk";
import { PortClient, createPortServer, sdkRpcBackend } from "@stellar-forge/port";

const client = new PortClient(sdkRpcBackend(new rpc.Server("https://soroban-testnet.stellar.org")));
// Every HAL link is built from publicBaseUrl, never from the Host header.
createPortServer(client, { publicBaseUrl: "http://localhost:3000" }).listen(3000);
```

## The command line

```
# serve the Horizon compatible API
sf-port serve --rpc https://soroban-testnet.stellar.org --port 3000 \
  --public-url https://port.example.com

# migrate a source file from the Horizon client
sf-port codemod src/horizon-client.ts --write
```

## What it does not do

It is not a complete Horizon replacement. The endpoints that need a view the RPC
cannot serve cheaply, such as a global asset list, are not implemented.
