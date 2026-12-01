import type { HorizonPayment } from "./horizon.js";
import { resolvePayments, transferFilters } from "./payments.js";
import type { RpcBackend } from "./rpc.js";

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
      } catch {
        await sleep(pollIntervalMs);
        continue;
      }

      if (page.events.length > 0) {
        cursor = page.cursor;
        startLedger = undefined;
        const { payments } = await resolvePayments(backend, page.events, {
          ...(options.networkPassphrase ? { networkPassphrase: options.networkPassphrase } : {}),
        });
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
