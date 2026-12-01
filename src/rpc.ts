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
  /**
   * Consecutive transactions in application order. `cursor` is exclusive and
   * cannot be combined with `startLedger`; `limit` is at most 200. Verified on
   * RPC 30.0.1: to start at transaction (L, a), pass toid(L, a, 0) - 1.
   */
  /**
   * Ledgers in order, unparsed. Optional: only the account close time and the
   * ledger-meta index use it.
   */
  getLedgers?(request: { startLedger?: number; cursor?: string; limit: number }): Promise<{
    ledgers: ReadonlyArray<{ sequence: number; ledgerCloseTime: string; metadataXdr?: string }>;
    cursor: string;
    latestLedger: number;
    oldestLedger: number;
  }>;
  getTransactions(request: { startLedger?: number; cursor?: string; limit: number }): Promise<{
    transactions: ReadonlyArray<RpcTransaction & { txHash: string; ledger: number; applicationOrder: number }>;
    cursor: string;
  }>;
}

/** A ledger entry as getLedgerEntries returns it. */
export interface LedgerEntryResult {
  key: xdr.LedgerKey;
  val: xdr.LedgerEntryData;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
  /** The entry extension; v1 carries the sponsoring account. */
  ext?: xdr.LedgerEntryExt;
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
  getTransactions(request: unknown): Promise<unknown>;
  /** The unparsed variant; avoids decoding ~30 KB of metadata per transaction. */
  _getTransactions?(request: unknown): Promise<unknown>;
  /** The unparsed variant; the parsed one drops the entry extension (sponsor). */
  _getLedgerEntries?(...keys: xdr.LedgerKey[]): Promise<{
    entries?: ReadonlyArray<{ key: string; xdr: string; lastModifiedLedgerSeq?: number; liveUntilLedgerSeq?: number; extXdr?: string }>;
    latestLedger: number;
  }>;
  /** Unparsed ledgers; the parsed variant decodes ~700 KB of metadata per ledger. */
  _getLedgers?(request: unknown): Promise<unknown>;
}): RpcBackend {
  return {
    getLedgerEntries: async (...keys) => {
      if (!server._getLedgerEntries) {
        return server.getLedgerEntries(...keys);
      }
      const raw = await server._getLedgerEntries(...keys);
      return {
        latestLedger: raw.latestLedger,
        entries: (raw.entries ?? []).map((e) => ({
          key: xdr.LedgerKey.fromXDR(e.key, "base64"),
          val: xdr.LedgerEntryData.fromXDR(e.xdr, "base64"),
          ...(e.lastModifiedLedgerSeq !== undefined ? { lastModifiedLedgerSeq: e.lastModifiedLedgerSeq } : {}),
          ...(e.liveUntilLedgerSeq !== undefined ? { liveUntilLedgerSeq: e.liveUntilLedgerSeq } : {}),
          ...(e.extXdr ? { ext: xdr.LedgerEntryExt.fromXDR(e.extXdr, "base64") } : {}),
        })),
      };
    },
    ...(server._getLedgers
      ? {
          getLedgers: ({ startLedger, cursor, limit }: { startLedger?: number; cursor?: string; limit: number }) =>
            server._getLedgers!({
              ...(startLedger !== undefined ? { startLedger } : {}),
              pagination: { limit, ...(cursor !== undefined ? { cursor } : {}) },
            }) as ReturnType<NonNullable<RpcBackend["getLedgers"]>>,
        }
      : {}),
    getAccountEntry: (address) => server.getAccountEntry(address),
    getHealth: () => server.getHealth(),
    getEvents: (request) => server.getEvents(request) as Promise<never>,
    getTransaction: (hash) => server.getTransaction(hash) as Promise<RpcTransaction>,
    getTransactions: ({ startLedger, cursor, limit }) => {
      const request = {
        ...(startLedger !== undefined ? { startLedger } : {}),
        pagination: { limit, ...(cursor !== undefined ? { cursor } : {}) },
      };
      const call = server._getTransactions ? server._getTransactions(request) : server.getTransactions(request);
      return call as ReturnType<RpcBackend["getTransactions"]>;
    },
  };
}
