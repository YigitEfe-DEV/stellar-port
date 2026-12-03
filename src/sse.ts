import type { Problem } from "./errors.js";
import type { HorizonPayment } from "./horizon.js";
import { resolvePayments, transferFilters } from "./payments.js";
import { classifyUpstreamError, UpstreamError, type RpcBackend } from "./rpc.js";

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

/** Format a payment the way the Horizon stream does. */
export function formatPaymentFrame(payment: HorizonPayment): string {
  return formatSseFrame("payment", payment, payment.paging_token);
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
  /** Only stream the payments of these accounts, when given. */
  readonly accounts?: readonly string[];
  /** The ledger to start from. */
  readonly startLedger?: number;
  /** An RPC event cursor to start after; takes precedence over startLedger. */
  readonly cursor?: string;
  /** How many events to ask for per request. */
  readonly limit?: number;
  /** How long to wait between two polls, in milliseconds. */
  readonly pollIntervalMs?: number;
  /** The network passphrase, used to parse transaction envelopes. */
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
  /** The payments, in the order they happened. */
  [Symbol.asyncIterator](): AsyncIterator<HorizonPayment>;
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
  // RPC can filter on one account (two topic filters); more accounts are
  // filtered here, on top of the unfiltered transfer feed.
  const accounts = options.accounts ?? [];
  const filters = transferFilters(accounts.length === 1 ? accounts[0] : undefined);

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function* iterate(): AsyncGenerator<HorizonPayment> {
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
        const { payments, skipped } = await resolvePayments(backend, page.events, {
          ...(options.networkPassphrase ? { networkPassphrase: options.networkPassphrase } : {}),
        });
        // A transfer whose transaction could not be read may be a payment:
        // fail rather than skip it silently, and keep the cursor before it.
        if (skipped.transaction_unavailable > 0) {
          throw new UpstreamError("unavailable", "getTransaction", skipped.transaction_unavailable + " transaction(s) could not be read");
        }
        cursor = page.cursor;
        startLedger = undefined;
        for (const payment of payments) {
          if (accounts.length > 1 && !accounts.includes(payment.from) && !accounts.includes(payment.to)) {
            continue;
          }
          yield payment;
        }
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
