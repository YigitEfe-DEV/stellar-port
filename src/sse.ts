import type { Server, ServerResponse } from "node:http";
import { PortError, type Problem, unsupportedRecord, upstreamUnavailable } from "./errors.js";
import { withPaymentLinks } from "./hal.js";
import { paymentFilters, resolvePaymentRecords, type HorizonPaymentRecord, type ResolvedTransaction } from "./payment-records.js";
import { classifyUpstreamError, type RpcBackend } from "./rpc.js";

/**
 * Server sent events, in the format the Horizon payment stream uses.
 *
 * Horizon published a payments stream over server sent events, and a lot of
 * wallets and indexers still subscribe to it. The bridge republishes the same
 * stream, built from the events of Stellar RPC.
 */

/** Format one server sent event frame. */
export function formatSseFrame(event: string, data: unknown, id?: string): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  const lines = payload.split("\n").map((line) => "data: " + line);
  const frame = ["event: " + event, ...lines];
  if (id !== undefined) {
    frame.unshift("id: " + id);
  }
  return frame.join("\n") + "\n\n";
}

/**
 * Format a payment record the way the Horizon stream does. With `baseUrl` (the
 * normalised public base URL) the record carries the same `_links` as the
 * REST record, as Horizon's stream events do.
 */
export function formatPaymentFrame(record: HorizonPaymentRecord, baseUrl?: string): string {
  return formatSseFrame("payment", baseUrl === undefined ? record : withPaymentLinks(baseUrl, record), record.paging_token);
}

/**
 * The last frame of a stream that failed: `event: error` with the problem
 * document. A Port extension (Horizon closes the connection without a body);
 * EventSource clients see it as a message of type `error`, then reconnect with
 * `Last-Event-ID` set to the last payment they received.
 */
export function formatProblemFrame(problem: Problem): string {
  return formatSseFrame("error", problem);
}

/** The options of a payment stream. */
export interface PaymentStreamOptions {
  /**
   * Only stream the payments of these accounts, when given. With one account
   * the RPC filter narrows the events; with several the feed is filtered on
   * the participants of the operation, as Horizon does.
   */
  readonly accounts?: readonly string[];
  /** The ledger to start from. */
  readonly startLedger?: number;
  /** An RPC event cursor to start after; takes precedence over startLedger. */
  readonly cursor?: string;
  /** How many events to ask for per request. */
  readonly limit?: number;
  /** How long to wait between two polls, in milliseconds. */
  readonly pollIntervalMs?: number;
  /**
   * The network passphrase, used to parse transaction envelopes and to name
   * the Stellar Asset Contracts. Read from the node when it is not given.
   */
  readonly networkPassphrase?: string;
  /**
   * Transient upstream failures (timeout, node unavailable) tolerated in a
   * row before the stream fails. Default 5. Any other failure, a pruned
   * cursor among them, fails the stream at once.
   */
  readonly maxConsecutiveErrors?: number;
}

/** A payment stream, as an async iterable of payments. */
export interface PaymentStream {
  /** The payment records, in the order they happened. */
  [Symbol.asyncIterator](): AsyncIterator<HorizonPaymentRecord>;
  /** Stop the stream. */
  close(): void;
}

/**
 * Build a stream of payments out of the events of Stellar RPC.
 *
 * The RPC has no push interface for events, so the stream polls. The cursor of
 * the last page is remembered, so a poll that finds nothing new costs one
 * request and returns nothing.
 */
export function createPaymentStream(
  backend: RpcBackend,
  options: PaymentStreamOptions = {},
): PaymentStream {
  const limit = options.limit ?? 100;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxErrors = options.maxConsecutiveErrors ?? 5;
  let errors = 0;
  let closed = false;
  let cursor: string | undefined = options.cursor;
  let startLedger = options.startLedger;
  // RPC can filter on one account (five topic patterns); with several
  // accounts the global feed is filtered here, on the participants of the
  // operation, the way Horizon builds an account feed.
  const accounts = options.accounts ?? [];
  const filters = paymentFilters(accounts.length === 1 ? accounts[0] : undefined);
  // One record per operation: the events of one operation can straddle two
  // RPC batches, and a poll that finds the same batch again must not repeat
  // the record.
  const seen = new Set<string>();
  // One transaction cache for the life of the stream: the same transaction is
  // read again when its events straddle two batches. Bounded, so a stream
  // that runs for hours does not keep every transaction it ever resolved.
  const transactions = new Map<string, Promise<ResolvedTransaction | undefined>>();
  const TRANSACTION_CACHE_LIMIT = 256;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** The network of the node: the asset contract ids depend on it. */
  async function passphraseOf(): Promise<string> {
    if (options.networkPassphrase !== undefined) return options.networkPassphrase;
    if (!backend.getNetwork) throw upstreamUnavailable("getNetwork", "method_unavailable");
    return (await backend.getNetwork()).passphrase;
  }

  async function* iterate(): AsyncGenerator<HorizonPaymentRecord> {
    const passphrase = await passphraseOf();
    while (!closed) {
      const request = cursor
        ? { filters, cursor, limit }
        : { filters, ...(startLedger !== undefined ? { startLedger } : {}), limit };

      let page: Awaited<ReturnType<RpcBackend["getEvents"]>>;
      try {
        page = await backend.getEvents(request);
        errors = 0;
      } catch (error) {
        // D17: never swallow. Transient failures are retried a bounded number
        // of times; anything else (pruned cursor, malformed answer) ends the stream.
        const upstream = classifyUpstreamError("getEvents", error);
        if (closed) return;
        if ((upstream.kind === "timeout" || upstream.kind === "unavailable") && ++errors <= maxErrors) {
          await sleep(pollIntervalMs);
          continue;
        }
        throw upstream;
      }

      if (page.events.length > 0) {
        // Every payment-like operation Horizon lists in `/payments` (W06), not
        // only the classic ones: the stream carries the same records as the
        // REST page.
        const resolved = await resolvePaymentRecords(backend, page.events, {
          networkPassphrase: passphrase,
          ...(accounts.length > 0 ? { participants: accounts } : {}),
          transactions,
        });
        // A record whose transaction could not be read may be a payment: fail
        // rather than skip it silently, and keep the cursor before it.
        if (resolved.skipped.transaction_unavailable > 0) {
          throw upstreamUnavailable("getTransaction", "transaction_unavailable");
        }
        // The same for a payment-like operation Port cannot render.
        const unsupported = resolved.unsupported[0];
        if (unsupported !== undefined) {
          throw unsupportedRecord(unsupported.id, unsupported.reason);
        }
        // The oldest transactions go first: the ones still needed are the
        // recent ones, whose events straddle the current batch.
        while (transactions.size > TRANSACTION_CACHE_LIMIT) {
          const oldest = transactions.keys().next();
          if (oldest.done) break;
          transactions.delete(oldest.value);
        }
        cursor = page.cursor;
        startLedger = undefined;
        let fresh = 0;
        for (const record of resolved.records) {
          if (seen.has(record.id)) continue;
          seen.add(record.id);
          fresh++;
          yield record;
        }
        // A poll that brought nothing new waits before the next one: a page of
        // records already seen must not turn the stream into a busy loop that
        // hammers the node.
        if (fresh === 0) await sleep(pollIntervalMs);
      } else {
        await sleep(pollIntervalMs);
      }
    }
  }

  return {
    [Symbol.asyncIterator]: iterate,
    close() {
      closed = true;
    },
  };
}

/** The heartbeat comment frame. EventSource clients ignore comments. */
export const SSE_HEARTBEAT_FRAME = ": keepalive\n\n";

/** Default interval between two heartbeat frames, in milliseconds. */
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

/**
 * Response headers of every event stream. `x-accel-buffering: no` tells nginx
 * (and proxies that honour it) not to buffer the stream; `no-cache` keeps
 * caches from storing it.
 */
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

/** Operational limits of the event streams of one server. */
export interface SseLimits {
  /**
   * Interval between two `: keepalive` comment frames, in milliseconds, so
   * proxies and load balancers do not close an idle stream. 0 disables.
   * Default 15000.
   */
  readonly heartbeatMs?: number;
  /**
   * Open event streams allowed at once in this process. A stream request over
   * the limit answers 503 before the stream opens. 0 or absent: no limit.
   */
  readonly maxStreams?: number;
}

/**
 * The open event streams of one server: limit, heartbeat and shutdown.
 * One per `createPortServer`; reach it with `sseStreamsOf(server)`.
 */
export class SseStreams {
  readonly heartbeatMs: number;
  readonly maxStreams: number;
  private readonly open = new Set<ServerResponse>();
  private drainingSince: number | undefined;

  constructor(limits: SseLimits = {}) {
    const heartbeat = limits.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    const max = limits.maxStreams ?? 0;
    if (!Number.isFinite(heartbeat) || heartbeat < 0) throw new Error("SSE heartbeat must be >= 0 ms");
    if (!Number.isInteger(max) || max < 0) throw new Error("SSE stream limit must be a whole number >= 0");
    this.heartbeatMs = heartbeat;
    this.maxStreams = max;
  }

  /** Streams open right now. */
  get size(): number {
    return this.open.size;
  }

  /** True once `closeAll()` has been called: no new stream is admitted. */
  get draining(): boolean {
    return this.drainingSince !== undefined;
  }

  /**
   * Count `response` as an open stream until it closes. Throws a 503 problem
   * (type `service_unavailable`, `extras.reason` `stream_limit` or
   * `shutting_down`) when the limit is reached or the server is draining. Call
   * it before any upstream work and before the headers are written.
   */
  admit(response: ServerResponse): void {
    if (this.draining) {
      response.setHeader("connection", "close");
      throw streamUnavailable("shutting_down", "This Port instance is shutting down. Reconnect to another instance.");
    }
    if (this.maxStreams > 0 && this.open.size >= this.maxStreams) {
      response.setHeader("retry-after", "5");
      throw streamUnavailable("stream_limit", "This Port instance serves its maximum number of event streams. Retry later.", {
        max_streams: String(this.maxStreams),
      });
    }
    this.open.add(response);
    response.once("close", () => this.open.delete(response));
  }

  /**
   * Write a heartbeat comment every `heartbeatMs` until the response ends.
   * Call it once the stream headers are sent.
   */
  startHeartbeat(response: ServerResponse): void {
    if (this.heartbeatMs === 0) return;
    const timer = setInterval(() => {
      if (response.writableEnded || response.destroyed) {
        clearInterval(timer);
        return;
      }
      response.write(SSE_HEARTBEAT_FRAME);
    }, this.heartbeatMs);
    timer.unref();
    response.once("close", () => clearInterval(timer));
  }

  /**
   * Stop admitting streams and end every open one (graceful shutdown). The
   * client sees a normal end of stream; an EventSource reconnects with
   * `Last-Event-ID`. Returns how many streams were ended.
   */
  closeAll(): number {
    this.drainingSince ??= Date.now();
    let ended = 0;
    for (const response of this.open) {
      if (!response.writableEnded) {
        response.end();
        ended += 1;
      }
    }
    return ended;
  }
}

function streamUnavailable(reason: string, detail: string, extras: Record<string, string> = {}): PortError {
  // Reuses Horizon's 503 type (`service_unavailable`, errors.ts defaultType).
  return new PortError(503, "Service Unavailable", { detail, extras: { reason, ...extras } });
}

const registries = new WeakMap<Server, SseStreams>();

/** Attach the stream registry of a server (createPortServer does this). */
export function attachSseStreams(server: Server, streams: SseStreams): void {
  registries.set(server, streams);
}

/** The stream registry of a server built by createPortServer, if any. */
export function sseStreamsOf(server: Server): SseStreams | undefined {
  return registries.get(server);
}
