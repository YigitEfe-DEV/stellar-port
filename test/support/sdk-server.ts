import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SdkRpcServer } from "../../src/rpc.js";

const RPC = join(import.meta.dirname, "..", "fixtures", "testnet", "2026-12-01", "rpc");
/** The JSON-RPC answer of a fixture: its result, or its error object thrown as the SDK does. */
export async function answer(name: string): Promise<unknown> {
  const body = JSON.parse(readFileSync(join(RPC, name + ".json"), "utf8")).body;
  if (body.error) throw body.error;
  return body.result;
}


/** An SDK-shaped server whose methods answer from fixtures unless overridden. */
export function sdkServer(overrides: Partial<Record<keyof SdkRpcServer, (...args: never[]) => Promise<unknown>>> = {}): SdkRpcServer {
  return {
    getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }),
    getAccountEntry: async () => null,
    getHealth: () => answer("getHealth"),
    getNetwork: () => answer("getNetwork"),
    getVersionInfo: () => answer("getVersionInfo"),
    _getLatestLedger: () => answer("getLatestLedger"),
    getEvents: () => answer("getEvents_anchor_ledger"),
    getTransaction: () => answer("getTransaction_anchor"),
    getTransactions: () => answer("getTransactions_anchor"),
    ...overrides,
  } as SdkRpcServer;
}

