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
    entries: ReadonlyArray<LedgerEntryResult>;
    latestLedger: number;
    latestLedgerCloseTimestamp?: string;
  }>;
  /** The ledger entry of an account, when it exists. */
  getAccountEntry(address: string): Promise<xdr.AccountEntry | null>;
  /** The ledger range the node retains. */
  getHealth(): Promise<{ latestLedger: number; oldestLedger: number }>;
  /** A page of events. */
  getEvents(request: {
    filters: ReadonlyArray<EventFilter>;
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
  getTransaction(hash: string): Promise<RpcTransaction>;
}

/** A ledger entry as getLedgerEntries returns it. */
export interface LedgerEntryResult {
  key: xdr.LedgerKey;
  val: xdr.LedgerEntryData;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

/**
 * One getEvents filter. Topics are base64 XDR `ScVal`s, `"*"` for any single
 * segment or `"**"` for any number of trailing segments.
 */
export interface EventFilter {
  type?: "contract" | "system";
  contractIds?: string[];
  topics?: string[][];
}

/**
 * A transaction as getTransaction returns it. The SDK parses `envelopeXdr`;
 * the raw JSON-RPC response carries it as base64. Both are accepted.
 */
export interface RpcTransaction {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  txHash?: string;
  ledger?: number;
  applicationOrder?: number;
  createdAt?: number | string;
  feeBump?: boolean;
  envelopeXdr?: xdr.TransactionEnvelope | string;
}

/** An event as the RPC returns it. */
export interface RpcEvent {
  id: string;
  type: "contract" | "system";
  ledger: number;
  ledgerClosedAt: string;
  transactionIndex: number;
  operationIndex: number;
  /** The hash of the transaction. Named `txHash` by RPC and SDK 17. */
  txHash?: string;
  /** @deprecated newer RPC servers no longer return it. */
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
    entries: ReadonlyArray<LedgerEntryResult>;
    latestLedger: number;
    latestLedgerCloseTimestamp?: string;
  }>;
  getAccountEntry(address: string): Promise<xdr.AccountEntry | null>;
  getHealth(): Promise<{ latestLedger: number; oldestLedger: number }>;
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
    getHealth: () => server.getHealth(),
    getEvents: (request) => server.getEvents(request) as Promise<never>,
    getTransaction: (hash) => server.getTransaction(hash) as Promise<RpcTransaction>,
  };
}
