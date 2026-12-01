#!/usr/bin/env node
/**
 * Capture paired Horizon and Stellar RPC responses from the public testnet.
 *
 * The fixtures anchor the compatibility work: every Horizon field the bridge
 * claims to reproduce is checked against a real Horizon response for the same
 * ledger, and every RPC field the bridge reads is checked against a real RPC
 * response. Nothing here is synthetic.
 *
 * Usage:
 *   node packages/port/scripts/capture-fixtures.mjs [outDir]
 *
 * Environment:
 *   HORIZON_URL  default https://horizon-testnet.stellar.org
 *   RPC_URL      default https://soroban-testnet.stellar.org
 *
 * The script only issues read requests. It never submits a transaction.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Keypair, xdr } from "@stellar/stellar-sdk";

const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const RPC = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const today = new Date().toISOString().slice(0, 10);
const outDir = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "test", "fixtures", "testnet", today));

mkdirSync(join(outDir, "horizon"), { recursive: true });
mkdirSync(join(outDir, "rpc"), { recursive: true });

async function horizon(name, path) {
  const response = await fetch(HORIZON + path, { headers: { accept: "application/hal+json" } });
  const body = await response.json();
  const record = { request: { method: "GET", path }, status: response.status, body };
  writeFileSync(join(outDir, "horizon", name + ".json"), JSON.stringify(record, null, 2) + "\n");
  return record;
}

let rpcId = 0;
async function rpc(name, method, params) {
  const request = { jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) };
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  const body = await response.json();
  const record = { request: { method, params: params ?? null }, status: response.status, body };
  writeFileSync(join(outDir, "rpc", name + ".json"), JSON.stringify(record, null, 2) + "\n");
  return record;
}

// 1. Anchor on a recent classic payment that RPC still retains.
const health = await rpc("getHealth", "getHealth");
const { oldestLedger, latestLedger } = health.body.result;

const recent = await horizon("payments_recent_desc", "/payments?order=desc&limit=200");
const records = recent.body._embedded.records;
const anchor =
  records.find((r) => r.type === "payment" && r.asset_type === "native") ??
  records.find((r) => r.type === "payment");
if (!anchor) {
  throw new Error("no classic payment in the latest 200 Horizon payment records");
}
const transaction = await horizon("transaction_anchor", "/transactions/" + anchor.transaction_hash);
const ledger = transaction.body.ledger;
if (ledger < oldestLedger || ledger > latestLedger) {
  throw new Error(`anchor ledger ${ledger} is outside the RPC window ${oldestLedger}..${latestLedger}`);
}

// 2. Horizon side.
await horizon("root", "/");
await horizon("ledger_anchor", "/ledgers/" + ledger);
await horizon("ledgers_page_asc", `/ledgers?order=asc&limit=3&cursor=${BigInt(ledger - 1) << 32n}`);
await horizon("transactions_in_ledger", `/ledgers/${ledger}/transactions?limit=10`);
await horizon("payments_in_ledger", `/ledgers/${ledger}/payments?limit=50&include_failed=true`);
await horizon("payment_anchor_page", `/payments?order=asc&limit=1&cursor=${BigInt(anchor.paging_token) - 1n}`);
await horizon("account_from", "/accounts/" + anchor.from);
await horizon("account_from_payments", `/accounts/${anchor.from}/payments?order=desc&limit=5`);
const firstContract = records.find((r) => r.type === "invoke_host_function");
if (firstContract) {
  await horizon("payment_invoke_host_function", "/operations/" + firstContract.id);
}

// Error shapes.
await horizon("error_tx_not_found", "/transactions/" + "0".repeat(64));
await horizon("error_bad_cursor", "/payments?cursor=not-a-cursor");
await horizon("error_limit_too_large", "/payments?limit=201");
await horizon("error_bad_order", "/payments?order=sideways");
await horizon("error_account_not_found", "/accounts/" + Keypair.random().publicKey());
await horizon("error_bad_account_id", "/accounts/GNOTANACCOUNT");

// 3. RPC side, for the same ledger.
await rpc("getNetwork", "getNetwork");
await rpc("getVersionInfo", "getVersionInfo");
await rpc("getLatestLedger", "getLatestLedger");
await rpc("getFeeStats", "getFeeStats");
await rpc("getLedgers_anchor", "getLedgers", { startLedger: ledger, pagination: { limit: 1 } });
await rpc("getTransactions_anchor", "getTransactions", { startLedger: ledger, pagination: { limit: 20 } });
await rpc("getTransaction_anchor", "getTransaction", { hash: anchor.transaction_hash });
await rpc("getTransaction_not_found", "getTransaction", { hash: "0".repeat(64) });
await rpc("getEvents_anchor_ledger", "getEvents", {
  startLedger: ledger,
  endLedger: ledger + 1,
  filters: [],
  pagination: { limit: 100 },
});
await rpc("getEvents_transfer_only", "getEvents", {
  startLedger: ledger,
  endLedger: ledger + 1,
  filters: [{ type: "contract", topics: [[xdr.ScVal.scvSymbol("transfer").toXDR("base64"), "**"]] }],
  pagination: { limit: 100 },
});
await rpc("getEvents_pruned", "getEvents", { startLedger: Math.max(1, oldestLedger - 1000), filters: [] });

const accountKey = xdr.LedgerKey.account(
  new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(anchor.from).xdrPublicKey() }),
).toXDR("base64");
await rpc("getLedgerEntries_account_from", "getLedgerEntries", { keys: [accountKey] });

const manifest = {
  capturedAt: new Date().toISOString(),
  horizon: HORIZON,
  rpc: RPC,
  rpcWindow: { oldestLedger, latestLedger },
  anchor: {
    ledger,
    transactionHash: anchor.transaction_hash,
    pagingToken: anchor.paging_token,
    from: anchor.from,
    to: anchor.to,
    assetType: anchor.asset_type,
  },
};
writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
process.stdout.write("fixtures written to " + outDir + "\n");
