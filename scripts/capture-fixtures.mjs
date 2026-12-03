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
 *   node scripts/capture-fixtures.mjs [outDir]
 *
 * Environment:
 *   HORIZON_URL  default https://horizon-testnet.stellar.org
 *   RPC_URL      default https://soroban-testnet.stellar.org
 *
 * The script only issues read requests. It never submits a transaction.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";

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

// 4. Payment-like operations by type (W06). Horizon `/payments` lists
// create_account, payment, path_payment_strict_*, account_merge and
// invoke_host_function (with a SAC event). For each type, find a recent
// record inside the RPC window, then capture the whole ledger on both sides:
// Horizon's payments of the ledger, RPC's events of the ledger and the
// getTransaction answer of every transaction with an asset event, plus the
// per-account Horizon payments of the participants of that ledger.
const PAYMENT_TYPES = [
  "payment",
  "create_account",
  "path_payment_strict_send",
  "path_payment_strict_receive",
  "account_merge",
  "invoke_host_function",
];
const ASSET_TOPICS = new Set(["transfer", "mint", "burn", "clawback"].map((s) => xdr.ScVal.scvSymbol(s).toXDR("base64")));
const ledgerOf = (id) => Number(BigInt(id) >> 32n);
const searchPages = Number(process.env.PAYMENT_SEARCH_PAGES ?? 30);

async function horizonGet(path) {
  const response = await fetch(HORIZON + path, { headers: { accept: "application/hal+json" } });
  return response.json();
}

// Candidates per type, newest first; the issuer-sent payment (a CAP-67 `mint`) is its own case.
const candidates = new Map(PAYMENT_TYPES.map((t) => [t, []]));
candidates.set("payment_from_issuer", []);
let next = "/payments?order=desc&limit=200";
for (let i = 0; i < searchPages && next; i++) {
  const body = await horizonGet(next);
  const page = body._embedded?.records ?? [];
  for (const r of page) {
    if (ledgerOf(r.id) < oldestLedger) continue;
    const key = r.type === "payment" && r.asset_issuer !== undefined && r.asset_issuer === r.from ? "payment_from_issuer" : r.type;
    const list = candidates.get(key);
    if (list && list.length < 5 && !list.some((c) => ledgerOf(c.id) === ledgerOf(r.id))) list.push(r);
  }
  if ([...candidates.values()].every((l) => l.length >= 5)) break;
  if (page.length < 200 || ledgerOf(page[page.length - 1].id) < oldestLedger) break;
  next = new URL(body._links.next.href).pathname + new URL(body._links.next.href).search;
}

// Per type, the candidate ledger with the fewest transactions (smaller fixtures).
const chosen = {};
for (const [type, list] of candidates) {
  let best;
  for (const r of list) {
    const ledgerBody = await horizonGet("/ledgers/" + ledgerOf(r.id));
    const count = (ledgerBody.successful_transaction_count ?? 0) + (ledgerBody.failed_transaction_count ?? 0);
    if (!best || count < best.count) best = { record: r, count };
  }
  if (best) chosen[type] = { id: best.record.id, ledger: ledgerOf(best.record.id), transactionHash: best.record.transaction_hash };
}

const ledgers = [...new Set(Object.values(chosen).map((c) => c.ledger))].sort((a, b) => a - b);
for (const ledger of ledgers) {
  const payments = await horizon(`payments_ledger_${ledger}`, `/ledgers/${ledger}/payments?limit=200`);
  if (payments.body._embedded.records.length >= 200) throw new Error(`ledger ${ledger} has 200+ payments; pick another`);
  const events = await rpc(`getEvents_ledger_${ledger}`, "getEvents", {
    startLedger: ledger,
    endLedger: ledger + 1,
    filters: [],
    pagination: { limit: 10000 },
  });
  const hashes = [
    ...new Set(
      events.body.result.events.filter((e) => e.type === "contract" && ASSET_TOPICS.has(e.topic?.[0])).map((e) => e.txHash),
    ),
  ];
  const calls = [];
  for (const hash of hashes) {
    const request = { jsonrpc: "2.0", id: ++rpcId, method: "getTransaction", params: { hash } };
    const response = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    calls.push({ request: { method: "getTransaction", params: { hash } }, status: response.status, body: await response.json() });
  }
  writeFileSync(join(outDir, "rpc", `getTransaction_ledger_${ledger}.json`), JSON.stringify({ calls }, null, 2) + "\n");

  // Account feeds of the ledger's participants, restricted to the ledger by cursor.
  const accounts = new Set();
  for (const r of payments.body._embedded.records) {
    for (const key of ["source_account", "from", "to", "funder", "account", "into"]) {
      if (typeof r[key] === "string" && r[key].startsWith("G")) accounts.add(r[key]);
    }
  }
  // Counterparties that appear only in events (offer owners of a path payment)
  // show whether Horizon lists the operation for them.
  for (const e of events.body.result.events) {
    if (e.type !== "contract" || !ASSET_TOPICS.has(e.topic?.[0])) continue;
    for (const t of e.topic.slice(1)) {
      let address;
      try {
        address = Address.fromScVal(xdr.ScVal.fromXDR(t, "base64")).toString();
      } catch {
        continue; // not an address topic (the SEP-11 asset string)
      }
      if (address.startsWith("G")) accounts.add(address);
    }
  }
  const sorted = [...accounts].sort().slice(0, 40);
  const accountCalls = [];
  for (const account of sorted) {
    const path = `/accounts/${account}/payments?order=asc&limit=200&cursor=${BigInt(ledger) << 32n}`;
    const response = await fetch(HORIZON + path, { headers: { accept: "application/hal+json" } });
    accountCalls.push({ request: { method: "GET", path }, status: response.status, body: await response.json() });
  }
  writeFileSync(join(outDir, "horizon", `account_payments_ledger_${ledger}.json`), JSON.stringify({ calls: accountCalls }, null, 2) + "\n");
}

// The root and the close time of its latest ledger, read right after it.
const rootNow = await horizon("root_latest", "/");
await rpc("getLedgers_root_latest", "getLedgers", {
  startLedger: rootNow.body.history_latest_ledger,
  pagination: { limit: 1 },
});

const manifest = {
  capturedAt: new Date().toISOString(),
  horizon: HORIZON,
  rpc: RPC,
  rpcWindow: { oldestLedger, latestLedger },
  paymentTypes: chosen,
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
