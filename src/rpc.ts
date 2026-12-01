import { xdr } from "@stellar/stellar-sdk";

/**
 * The part of the Stellar RPC API that the bridge uses.
 *
 * Keeping the surface small has two payoffs: the bridge can be tested without a
 * node, and it does not tie itself to the exact shape of the SDK client.
 */
export interface RpcBackend {
  /** The ledger entries that match the given keys. */
  getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<{
    entries: ReadonlyArray<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData; liveUntilLedgerSeq?: number }>;
    latestLedger: number;
    latestLedgerCloseTimestamp?: string;
  }>;
  /** The ledger entry of an account, when it exists. */
  getAccountEntry(address: string): Promise<xdr.AccountEntry | null>;
  /** A page of events. */
  getEvents(request: {
    filters: ReadonlyArray<{ type?: "contract" | "system"; contractIds?: string[] }>;
    startLedger?: number;
    endLedger?: number;
    cursor?: string;
    limit?: number;
  }): Promise<{
    events: ReadonlyArray<RpcEvent>;
    cursor: string;
    latestLedger: number;
    oldestLedger: number;
  }>;
  /** A transaction, by hash. */
  getTransaction(hash: string): Promise<unknown>;
}

/** An event as the RPC returns it. */
export interface RpcEvent {
  id: string;
  type: "contract" | "system";
  ledger: number;
  ledgerClosedAt: string;
  transactionIndex: number;
  operationIndex: number;
  transactionHash?: string;
  inSuccessfulContractCall?: boolean;
  cursor?: string;
  contractId?: unknown;
  topic?: xdr.ScVal[];
  value?: xdr.ScVal;
}

/**
 * Adapt the Stellar SDK RPC client to the RpcBackend interface.
 *
 * The SDK client is typed for the full RPC surface, so the adapter keeps the
 * parts the bridge needs and drops the rest.
 */
export function sdkRpcBackend(server: {
  getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<{
    entries: ReadonlyArray<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData; liveUntilLedgerSeq?: number }>;
    latestLedger: number;
    latestLedgerCloseTimestamp?: string;
  }>;
  getAccountEntry(address: string): Promise<xdr.AccountEntry | null>;
  getEvents(request: unknown): Promise<{
    events: ReadonlyArray<RpcEvent>;
    cursor: string;
    latestLedger: number;
    oldestLedger: number;
  }>;
  getTransaction(hash: string): Promise<unknown>;
}): RpcBackend {
  return {
    getLedgerEntries: (...keys) => server.getLedgerEntries(...keys),
    getAccountEntry: (address) => server.getAccountEntry(address),
    getEvents: (request) => server.getEvents(request) as Promise<never>,
    getTransaction: (hash) => server.getTransaction(hash) as Promise<never>,
  };
}
