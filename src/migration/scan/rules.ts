import type { ScanFinding } from "../../contracts.js";

type Support = ScanFinding["support"];

/**
 * Port's claimed support per Horizon endpoint, copied from
 * docs/endpoint-matrix.md (version 0, week 02 status line): `payments` and
 * `accounts/{id}` are `partial`; the other P0-P2 rows are `planned`; the
 * "Out of profile" list is `unsupported`. Update together with the matrix.
 */
export const ENDPOINT_SUPPORT: Readonly<Record<string, { readonly support: Support; readonly matrix: string }>> = {
  "/": { support: "partial", matrix: "P0 GET / (D12)" },
  "/payments": { support: "partial", matrix: "P0 GET /payments" },
  "/accounts/{id}/payments": { support: "partial", matrix: "P0 GET /accounts/{id}/payments" },
  "/accounts/{id}": { support: "partial", matrix: "P1 GET /accounts/{id}" },
  "/transactions/{hash}": { support: "planned", matrix: "P1 GET /transactions/{hash}" },
  "/transactions": { support: "planned", matrix: "P1 GET /transactions" },
  "/ledgers/{sequence}": { support: "planned", matrix: "P1 GET /ledgers/{sequence}" },
  "/ledgers": { support: "planned", matrix: "P1 GET /ledgers" },
  "POST /transactions": { support: "planned", matrix: "P2 POST /transactions" },
  "/operations": { support: "unsupported", matrix: "Out of profile" },
  "/effects": { support: "unsupported", matrix: "Out of profile" },
  "/offers": { support: "unsupported", matrix: "Out of profile" },
  "/trades": { support: "unsupported", matrix: "Out of profile" },
  "/liquidity_pools": { support: "unsupported", matrix: "Out of profile" },
  "/claimable_balances": { support: "unsupported", matrix: "Out of profile" },
  "/assets": { support: "unsupported", matrix: "Out of profile" },
  "/order_book": { support: "unsupported", matrix: "Out of profile" },
  "/paths": { support: "unsupported", matrix: "Out of profile" },
  "/fee_stats": { support: "unsupported", matrix: "Out of profile (candidate getFeeStats)" },
  "/accounts": { support: "unsupported", matrix: "not in the matrix (account list by signer/asset/sponsor)" },
};

/** Suggested RPC-native replacement per endpoint (null: none exists). */
export const RPC_NATIVE: Readonly<Record<string, string | null>> = {
  "/": "getNetwork + getVersionInfo + getHealth + getLatestLedger",
  "/payments": "getEvents (CAP-67 transfer topics)",
  "/accounts/{id}/payments": "getEvents (CAP-67 transfer, account in topic[1]/topic[2])",
  "/accounts/{id}": "getLedgerEntries (account key) or rpc.Server.getAccount",
  "/transactions/{hash}": "getTransaction",
  "/transactions": "getTransactions",
  "/ledgers/{sequence}": "getLedgers",
  "/ledgers": "getLedgers",
  "POST /transactions": "sendTransaction + getTransaction polling",
  "/operations": "getTransactions + envelope XDR decode",
  "/effects": null,
  "/offers": "getLedgerEntries (offer keys, needs known ids)",
  "/trades": null,
  "/liquidity_pools": "getLedgerEntries (pool keys, needs known ids)",
  "/claimable_balances": "getLedgerEntries (claimable balance keys, needs known ids)",
  "/assets": null,
  "/order_book": null,
  "/paths": null,
  "/fee_stats": "getFeeStats",
  "/accounts": null,
};

export interface ScanRule {
  /** Label written to `ScanFinding.usage`. */
  readonly usage: string;
  /** Matched against the whole file; may span lines. Must be global. */
  readonly pattern: RegExp;
  /** Endpoint key in ENDPOINT_SUPPORT, or null when the call has no single endpoint. */
  readonly endpoint: string | null;
  /** Used when `endpoint` is null. */
  readonly support?: Support;
  readonly rpcNative?: string | null;
}

const ws = String.raw`\s*`;
const call = (name: string) => new RegExp(String.raw`\.${name}${ws}\(${ws}\)`, "g");
const chain = (first: string, second: string) =>
  new RegExp(String.raw`\.${first}${ws}\(${ws}\)${ws}\.${second}${ws}\(`, "g");

/**
 * Rules in priority order: a more specific rule claims its match span, and a
 * later rule matching inside a claimed span is not reported again.
 */
export const RULES: readonly ScanRule[] = [
  { usage: "Horizon.Server", pattern: /\bHorizon\s*\.\s*Server\b/g, endpoint: null, support: "partial", rpcNative: "new rpc.Server(url)" },
  { usage: ".submitTransaction(", pattern: /\.submitTransaction\s*\(/g, endpoint: "POST /transactions" },
  { usage: ".submitAsyncTransaction(", pattern: /\.submitAsyncTransaction\s*\(/g, endpoint: "POST /transactions" },
  { usage: ".loadAccount(", pattern: /\.loadAccount\s*\(/g, endpoint: "/accounts/{id}" },
  { usage: ".payments().forAccount(", pattern: chain("payments", "forAccount"), endpoint: "/accounts/{id}/payments" },
  { usage: ".payments().forLedger(", pattern: chain("payments", "forLedger"), endpoint: null, support: "unsupported", rpcNative: "getEvents (startLedger/endLedger)" },
  { usage: ".payments().forTransaction(", pattern: chain("payments", "forTransaction"), endpoint: null, support: "unsupported", rpcNative: "getTransaction + envelope XDR decode" },
  { usage: ".payments()", pattern: call("payments"), endpoint: "/payments" },
  { usage: ".accounts().accountId(", pattern: chain("accounts", "accountId"), endpoint: "/accounts/{id}" },
  { usage: ".accounts()", pattern: call("accounts"), endpoint: "/accounts" },
  { usage: ".transactions().transaction(", pattern: chain("transactions", "transaction"), endpoint: "/transactions/{hash}" },
  { usage: ".transactions()", pattern: call("transactions"), endpoint: "/transactions" },
  { usage: ".ledgers().ledger(", pattern: chain("ledgers", "ledger"), endpoint: "/ledgers/{sequence}" },
  { usage: ".ledgers()", pattern: call("ledgers"), endpoint: "/ledgers" },
  { usage: ".operations()", pattern: call("operations"), endpoint: "/operations" },
  { usage: ".effects()", pattern: call("effects"), endpoint: "/effects" },
  { usage: ".offers()", pattern: call("offers"), endpoint: "/offers" },
  { usage: ".trades()", pattern: call("trades"), endpoint: "/trades" },
  { usage: ".liquidityPools()", pattern: call("liquidityPools"), endpoint: "/liquidity_pools" },
  { usage: ".claimableBalances()", pattern: call("claimableBalances"), endpoint: "/claimable_balances" },
  { usage: ".assets()", pattern: call("assets"), endpoint: "/assets" },
  { usage: ".orderbook(", pattern: /\.orderbook\s*\(/g, endpoint: "/order_book" },
  { usage: ".strictSendPaths(", pattern: /\.strictSendPaths\s*\(/g, endpoint: "/paths" },
  { usage: ".strictReceivePaths(", pattern: /\.strictReceivePaths\s*\(/g, endpoint: "/paths" },
  { usage: ".feeStats()", pattern: call("feeStats"), endpoint: "/fee_stats" },
  { usage: ".fetchBaseFee()", pattern: call("fetchBaseFee"), endpoint: "/fee_stats" },
  {
    usage: ".stream(",
    pattern: /\.stream\s*\(/g,
    endpoint: null,
    support: "partial",
    rpcNative: "poll getEvents / getTransactions / getLedgers with a cursor (RPC has no streaming)",
  },
];

/** A literal Horizon URL; the path decides the endpoint. */
export const HORIZON_URL = /https?:\/\/horizon[\w.-]*(?::\d+)?(\/[^\s'"`)]*)?/g;

/** Map a literal Horizon URL path to an endpoint key. */
export function endpointOfPath(path: string): string | null {
  const bare = path.split(/[?#]/)[0] as string;
  const segments = bare.split("/").filter((s) => s !== "" && !s.startsWith("$") && !s.startsWith("{"));
  // "https://horizon.../accounts/" + id: a trailing slash means a concatenated id follows.
  if (bare.endsWith("/") && segments.length > 0) segments.push("{id}");
  const [first, second, third] = segments;
  if (first === undefined) return "/";
  if (first === "accounts") {
    if (second === undefined) return "/accounts";
    if (third === "payments") return "/accounts/{id}/payments";
    if (third === undefined) return "/accounts/{id}";
    return null;
  }
  if (first === "transactions") return second === undefined ? "/transactions" : "/transactions/{hash}";
  if (first === "ledgers") return second === undefined ? "/ledgers" : third === undefined ? "/ledgers/{sequence}" : null;
  if (first === "paths") return "/paths";
  const key = "/" + first;
  return key in ENDPOINT_SUPPORT ? key : null;
}
