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
  /** The ledger range the node retains. Close times are Unix seconds, as strings. */
  getHealth(): Promise<RpcHealth>;
  /** The network the node serves. Optional: only the capability probe and `GET /` use it. */
  getNetwork?(): Promise<RpcNetwork>;
  /** The RPC and captive-core versions. Optional, as getNetwork. */
  getVersionInfo?(): Promise<RpcVersionInfo>;
  /** The latest ledger the node closed. Optional, as getNetwork. */
  getLatestLedger?(): Promise<RpcLatestLedger>;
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
    ledgers: ReadonlyArray<{ sequence: number; ledgerCloseTime: string; hash?: string; headerXdr?: string; metadataXdr?: string }>;
    cursor: string;
    latestLedger: number;
    oldestLedger: number;
  }>;
  getTransactions(request: { startLedger?: number; cursor?: string; limit: number }): Promise<{
    transactions: ReadonlyArray<RpcTransaction & { txHash: string; ledger: number; applicationOrder: number }>;
    cursor: string;
  }>;
}

/** getHealth, as RPC returns it (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getHealth). */
export interface RpcHealth {
  latestLedger: number;
  oldestLedger: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
  ledgerRetentionWindow?: number;
  status?: string;
}

/** getNetwork (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getNetwork). */
export interface RpcNetwork {
  passphrase: string;
  /** Null when the node did not report one. */
  protocolVersion: number | null;
}

/** getVersionInfo (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getVersionInfo). */
export interface RpcVersionInfo {
  version: string;
  protocolVersion: number | null;
  captiveCoreVersion: string | null;
}

/** getLatestLedger, without the header and metadata XDR. */
export interface RpcLatestLedger {
  sequence: number;
  protocolVersion: number | null;
  /** Unix seconds, as a string. */
  closeTime?: string;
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
  /** Base64 TransactionResult (raw) or parsed (SDK). */
  resultXdr?: unknown;
  /** The retention window at the time of the call (getTransaction only). */
  oldestLedger?: number;
  latestLedger?: number;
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
 * Why an upstream RPC call failed.
 *
 * - `timeout`: no answer within the per-call timeout.
 * - `unavailable`: the node could not be reached or answered HTTP 429/5xx.
 * - `method_unavailable`: JSON-RPC -32601, the node does not implement the method.
 * - `pruned`: the requested ledger is outside the retention window. RPC answers
 *   JSON-RPC -32600 "startLedger must be within the ledger range: A - B"
 *   (fixture rpc/getEvents_pruned).
 * - `rpc_error`: any other JSON-RPC error object.
 * - `malformed`: the answer does not have the documented shape.
 * - `aborted`: the caller cancelled the call.
 * - `unknown`: anything else. Not retried.
 */
export type UpstreamErrorKind =
  | "timeout"
  | "unavailable"
  | "method_unavailable"
  | "pruned"
  | "rpc_error"
  | "malformed"
  | "aborted"
  | "unknown";

/** A failed RPC call, classified. */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  readonly method: string;
  /** The JSON-RPC error code, when the node answered with one. */
  readonly code: number | undefined;
  /** For `pruned`: the oldest ledger the node reported in its error message. */
  readonly oldestLedger: number | undefined;

  constructor(
    kind: UpstreamErrorKind,
    method: string,
    message: string,
    fields: { code?: number; oldestLedger?: number; cause?: unknown } = {},
  ) {
    super(method + ": " + message, fields.cause !== undefined ? { cause: fields.cause } : undefined);
    this.name = "UpstreamError";
    this.kind = kind;
    this.method = method;
    this.code = fields.code;
    this.oldestLedger = fields.oldestLedger;
  }
}

const NETWORK_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET"]);
const TIMEOUT_ERROR_CODES = new Set(["ETIMEDOUT", "ECONNABORTED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);

/**
 * Classify whatever an RPC call threw. The SDK throws the JSON-RPC `error`
 * object itself (`{ code, message }`, stellar-sdk 17 `rpc/jsonrpc.js`) and
 * HTTP-client errors for transport failures.
 */
export function classifyUpstreamError(method: string, error: unknown): UpstreamError {
  if (error instanceof UpstreamError) {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const e = error as { code?: unknown; message?: unknown; response?: { status?: unknown }; status?: unknown };
    const message = typeof e.message === "string" ? e.message : String(error);
    if (typeof e.code === "number") {
      if (e.code === -32601) {
        return new UpstreamError("method_unavailable", method, message, { code: e.code, cause: error });
      }
      const range = /must be within the ledger range:\s*(\d+)\s*-\s*(\d+)/.exec(message);
      if (e.code === -32600 && range) {
        return new UpstreamError("pruned", method, message, { code: e.code, oldestLedger: Number(range[1]), cause: error });
      }
      return new UpstreamError("rpc_error", method, message, { code: e.code, cause: error });
    }
    if (typeof e.code === "string" && TIMEOUT_ERROR_CODES.has(e.code)) {
      return new UpstreamError("timeout", method, message, { cause: error });
    }
    if (typeof e.code === "string" && NETWORK_ERROR_CODES.has(e.code)) {
      return new UpstreamError("unavailable", method, message, { cause: error });
    }
    const status = typeof e.response?.status === "number" ? e.response.status : typeof e.status === "number" ? e.status : undefined;
    if (status !== undefined && (status === 429 || status >= 500)) {
      return new UpstreamError("unavailable", method, "HTTP " + status, { cause: error });
    }
    if (status !== undefined) {
      return new UpstreamError("rpc_error", method, "HTTP " + status, { cause: error });
    }
    // fetch() in Node wraps socket errors in a TypeError with a `cause`.
    const cause = (error as { cause?: { code?: unknown } }).cause;
    if (error instanceof TypeError && typeof cause?.code === "string" && NETWORK_ERROR_CODES.has(cause.code)) {
      return new UpstreamError("unavailable", method, message, { cause: error });
    }
    return new UpstreamError("unknown", method, message, { cause: error });
  }
  return new UpstreamError("unknown", method, String(error), { cause: error });
}

/**
 * Every RpcBackend method is a read. The transport retries a call only when its
 * method is listed here; a write method added later (never planned: Port is
 * read only) would not be retried by accident.
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "getLedgerEntries",
  "getAccountEntry",
  "getHealth",
  "getNetwork",
  "getVersionInfo",
  "getLatestLedger",
  "getEvents",
  "getTransaction",
  "getTransactions",
  "getLedgers",
]);

const RETRYABLE: ReadonlySet<UpstreamErrorKind> = new Set(["timeout", "unavailable"]);

/** Timeout, retry and cancellation for RPC calls. */
export interface TransportOptions {
  /** Per attempt, in milliseconds. Default 10 000; 0 disables. */
  readonly timeoutMs?: number;
  /** Extra attempts for a read that timed out or found the node unavailable. Default 2. */
  readonly retries?: number;
  /** First backoff delay; doubles per retry up to `maxBackoffMs`. Default 250. */
  readonly backoffMs?: number;
  /** Default 2 000. */
  readonly maxBackoffMs?: number;
  /**
   * Cancels every pending and future call (e.g. at shutdown). stellar-sdk 17
   * takes no per-request AbortSignal, so an aborted call stops being awaited
   * and is not retried; its socket is bounded by the SDK client's own
   * `timeout` option (the CLI sets it to the same value).
   */
  readonly signal?: AbortSignal;
  /** For tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run one upstream call with timeout, bounded retry (reads only) and cancellation. */
export async function callUpstream<T>(method: string, call: () => Promise<T>, options: TransportOptions = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const retries = READ_METHODS.has(method) ? Math.max(0, options.retries ?? 2) : 0;
  const backoff = options.backoffMs ?? 250;
  const maxBackoff = options.maxBackoffMs ?? 2_000;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) {
      throw new UpstreamError("aborted", method, "cancelled");
    }
    try {
      return await attemptOnce(method, call, timeoutMs, options.signal);
    } catch (error) {
      const upstream = classifyUpstreamError(method, error);
      if (attempt >= retries || !RETRYABLE.has(upstream.kind)) {
        throw upstream;
      }
      await sleep(Math.min(maxBackoff, backoff * 2 ** attempt));
    }
  }
}

function attemptOnce<T>(method: string, call: () => Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new UpstreamError("aborted", method, "cancelled")));
    const timer =
      timeoutMs > 0
        ? setTimeout(() => finish(() => reject(new UpstreamError("timeout", method, "no answer within " + timeoutMs + " ms"))), timeoutMs)
        : undefined;
    signal?.addEventListener("abort", onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = call();
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/**
 * Wrap every method of a backend with `callUpstream`. The SDK adapter does
 * this already; it is exported for other backends (tests, custom transports).
 */
export function reliableBackend(backend: RpcBackend, options: TransportOptions = {}): RpcBackend {
  const wrapped: Record<string, unknown> = {};
  for (const method of READ_METHODS) {
    const fn = (backend as unknown as Record<string, unknown>)[method];
    if (typeof fn === "function") {
      wrapped[method] = (...args: unknown[]) =>
        callUpstream(method, () => (fn as (...a: unknown[]) => Promise<unknown>).apply(backend, args), options);
    }
  }
  return wrapped as unknown as RpcBackend;
}

function malformed(method: string, what: string): UpstreamError {
  return new UpstreamError("malformed", method, "malformed response: " + what);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isLedger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** RPC reports protocol versions as JSON numbers; some SDK types say string. */
function protocolOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d{1,9}$/.test(value)) return Number.parseInt(value, 10);
  return null;
}

function check<T>(method: string, value: unknown, valid: (v: Record<string, unknown>) => boolean, what: string): T {
  if (!isRecord(value) || !valid(value)) {
    throw malformed(method, what);
  }
  return value as T;
}

/** The part of the stellar-sdk `rpc.Server` the adapter uses. */
export interface SdkRpcServer {
  getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<{
    entries: ReadonlyArray<LedgerEntryResult>;
    latestLedger: number;
    latestLedgerCloseTimestamp?: string;
  }>;
  getAccountEntry(address: string): Promise<xdr.AccountEntry | null>;
  getHealth(): Promise<unknown>;
  getNetwork?(): Promise<unknown>;
  getVersionInfo?(): Promise<unknown>;
  /** Unparsed; the parsed variant decodes the header and metadata XDR. */
  _getLatestLedger?(): Promise<unknown>;
  getLatestLedger?(): Promise<unknown>;
  getEvents(request: unknown): Promise<unknown>;
  getTransaction(hash: string): Promise<unknown>;
  /** Unparsed; keeps the envelope and result XDR byte-identical and skips decoding the metadata. */
  _getTransaction?(hash: string): Promise<unknown>;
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
}

/**
 * Adapt the Stellar SDK RPC client to the RpcBackend interface.
 *
 * The SDK client is typed for the full RPC surface, so the adapter keeps the
 * parts the bridge needs and drops the rest. Every call goes through
 * `callUpstream` (timeout, bounded retry for reads, cancellation), and every
 * answer is checked for the documented shape: a malformed answer is an
 * `UpstreamError("malformed")`, never a partial record.
 */
export function sdkRpcBackend(server: SdkRpcServer, transport: TransportOptions = {}): RpcBackend {
  return reliableBackend(rawSdkBackend(server), transport);
}

function rawSdkBackend(server: SdkRpcServer): RpcBackend {
  const getLatestLedger = server._getLatestLedger ?? server.getLatestLedger;
  return {
    getLedgerEntries: async (...keys) => {
      if (!server._getLedgerEntries) {
        return check("getLedgerEntries", await server.getLedgerEntries(...keys), (v) => Array.isArray(v.entries) && isLedger(v.latestLedger), "entries/latestLedger");
      }
      const raw = check<{
        entries?: ReadonlyArray<{ key: string; xdr: string; lastModifiedLedgerSeq?: number; liveUntilLedgerSeq?: number; extXdr?: string }>;
        latestLedger: number;
      }>("getLedgerEntries", await server._getLedgerEntries(...keys), (v) => (v.entries === undefined || Array.isArray(v.entries)) && isLedger(v.latestLedger), "entries/latestLedger");
      try {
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
      } catch (error) {
        throw new UpstreamError("malformed", "getLedgerEntries", "undecodable entry XDR", { cause: error });
      }
    },
    ...(server._getLedgers
      ? {
          getLedgers: async ({ startLedger, cursor, limit }: { startLedger?: number; cursor?: string; limit: number }) =>
            check<Awaited<ReturnType<NonNullable<RpcBackend["getLedgers"]>>>>(
              "getLedgers",
              await server._getLedgers!({
                ...(startLedger !== undefined ? { startLedger } : {}),
                pagination: { limit, ...(cursor !== undefined ? { cursor } : {}) },
              }),
              (v) => Array.isArray(v.ledgers) && isLedger(v.latestLedger) && isLedger(v.oldestLedger),
              "ledgers/latestLedger/oldestLedger",
            ),
        }
      : {}),
    getAccountEntry: (address) => server.getAccountEntry(address),
    getHealth: async () =>
      check<RpcHealth>("getHealth", await server.getHealth(), (v) => isLedger(v.latestLedger) && isLedger(v.oldestLedger), "latestLedger/oldestLedger"),
    ...(server.getNetwork
      ? {
          getNetwork: async (): Promise<RpcNetwork> => {
            const v = check<Record<string, unknown>>("getNetwork", await server.getNetwork!(), (r) => typeof r.passphrase === "string" && r.passphrase !== "", "passphrase");
            return { passphrase: v.passphrase as string, protocolVersion: protocolOf(v.protocolVersion) };
          },
        }
      : {}),
    ...(server.getVersionInfo
      ? {
          getVersionInfo: async (): Promise<RpcVersionInfo> => {
            const v = check<Record<string, unknown>>("getVersionInfo", await server.getVersionInfo!(), (r) => typeof r.version === "string", "version");
            // RPC before 22 used snake_case names (stellar-rpc getVersionInfo docs).
            const core = v.captiveCoreVersion ?? v.captive_core_version;
            return {
              version: v.version as string,
              protocolVersion: protocolOf(v.protocolVersion ?? v.protocol_version),
              captiveCoreVersion: typeof core === "string" ? core : null,
            };
          },
        }
      : {}),
    ...(getLatestLedger
      ? {
          getLatestLedger: async (): Promise<RpcLatestLedger> => {
            const v = check<Record<string, unknown>>("getLatestLedger", await getLatestLedger.call(server), (r) => isLedger(r.sequence), "sequence");
            return {
              sequence: v.sequence as number,
              protocolVersion: protocolOf(v.protocolVersion),
              ...(typeof v.closeTime === "string" ? { closeTime: v.closeTime } : {}),
            };
          },
        }
      : {}),
    getEvents: async (request) =>
      check("getEvents", await server.getEvents(request), (v) => Array.isArray(v.events) && typeof v.cursor === "string", "events/cursor"),
    getTransaction: async (hash) =>
      check<RpcTransaction>(
        "getTransaction",
        await (server._getTransaction ? server._getTransaction(hash) : server.getTransaction(hash)),
        (v) => v.status === "SUCCESS" || v.status === "FAILED" || v.status === "NOT_FOUND",
        "status",
      ),
    getTransactions: async ({ startLedger, cursor, limit }) => {
      const request = {
        ...(startLedger !== undefined ? { startLedger } : {}),
        pagination: { limit, ...(cursor !== undefined ? { cursor } : {}) },
      };
      const call = server._getTransactions ? server._getTransactions(request) : server.getTransactions(request);
      return check("getTransactions", await call, (v) => Array.isArray(v.transactions) && typeof v.cursor === "string", "transactions/cursor");
    },
  };
}
