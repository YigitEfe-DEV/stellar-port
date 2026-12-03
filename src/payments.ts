import {
  FeeBumpTransaction,
  MuxedAccount,
  Networks,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { parseAmount } from "./amount.js";
import { decodeAssetEvent, paymentFromEvent, type HorizonPayment, type OperationContext } from "./horizon.js";
import type { EventFilter, RpcBackend, RpcEvent, RpcTransaction } from "./rpc.js";
import { encodeToid } from "./toid.js";

/**
 * Build Horizon payment records out of RPC events.
 *
 * An event alone does not say which classic operation emitted it, so the
 * resolver reads the transaction envelope of every event once and classifies
 * the event by its operation (ADR-002 §5). Events that cannot be classified are
 * counted, never guessed.
 */

/** Why an asset event did not become a payment. */
export type SkipReason =
  | "not_asset_event"
  | "fee"
  | "not_payment_operation"
  | "transaction_unavailable"
  | "operation_mismatch";

export interface ResolveResult {
  readonly payments: HorizonPayment[];
  readonly skipped: Readonly<Record<SkipReason, number>>;
}

const TRANSFER_TOPIC = xdr.ScVal.scvSymbol("transfer").toXDR("base64");

/**
 * getEvents filters for classic payments: every CAP-67 `transfer`, or, with an
 * account, the transfers from or to it.
 */
export function transferFilters(account?: string): EventFilter[] {
  if (account === undefined) {
    return [{ type: "contract", topics: [[TRANSFER_TOPIC, "**"]] }];
  }
  const address = xdr.ScVal.scvAddress(
    xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(account))),
  ).toXDR("base64");
  return [
    { type: "contract", topics: [[TRANSFER_TOPIC, address, "*", "*"]] },
    { type: "contract", topics: [[TRANSFER_TOPIC, "*", address, "*"]] },
  ];
}

/** Resolve the classic payments in a list of events, in event order. */
export async function resolvePayments(
  backend: Pick<RpcBackend, "getTransaction"> & Partial<Pick<RpcBackend, "getTransactions">>,
  events: ReadonlyArray<RpcEvent>,
  options: {
    networkPassphrase?: string;
    transactions?: Map<string, Promise<ParsedTransaction | undefined>>;
    /** How many RPC lookups may run at once. */
    concurrency?: number;
    /** Use getTransactions for ledgers with several candidates (default true when available). */
    batch?: boolean;
  } = {},
): Promise<ResolveResult> {
  const cache = options.transactions ?? new Map<string, Promise<ParsedTransaction | undefined>>();
  const passphrase = options.networkPassphrase ?? Networks.TESTNET;
  const skipped: Record<SkipReason, number> = {
    not_asset_event: 0,
    fee: 0,
    not_payment_operation: 0,
    transaction_unavailable: 0,
    operation_mismatch: 0,
  };
  const payments: HorizonPayment[] = [];

  // A classic payment moves value between accounts: an event with a contract
  // on either side comes from a contract call and needs no envelope lookup.
  const candidates = events.map((event) => {
    const decoded = decodeAssetEvent(event);
    const isCandidate =
      decoded?.kind === "transfer" &&
      event.txHash !== undefined &&
      !decoded.from?.startsWith("C") &&
      !decoded.to?.startsWith("C");
    return { event, decoded, isCandidate };
  });

  const fetch = (hash: string) => {
    let parsed = cache.get(hash);
    if (!parsed) {
      parsed = backend
        .getTransaction(hash)
        .then((tx) => parseTransaction(tx, passphrase))
        .catch(() => undefined);
      cache.set(hash, parsed);
    }
    return parsed;
  };
  const needed = new Map<string, Needed>();
  for (const { event, isCandidate } of candidates) {
    const hash = event.txHash as string;
    if (isCandidate && !cache.has(hash)) {
      needed.set(hash, { hash, ledger: event.ledger, order: event.transactionIndex });
    }
  }
  const concurrency = options.concurrency ?? 8;
  if (backend.getTransactions && options.batch !== false) {
    const sweep = backend.getTransactions.bind(backend);
    await mapLimit(sweepJobs([...needed.values()]), concurrency, async (job) => {
      try {
        const page = await sweep({ cursor: job.cursor, limit: job.limit });
        for (const tx of page.transactions) {
          if (!cache.has(tx.txHash)) {
            cache.set(tx.txHash, Promise.resolve(safeParse(tx, passphrase)));
          }
        }
      } catch {
        // Fall through: the hashes of a failed sweep are fetched one by one.
      }
    });
  }
  // Singles, and anything a sweep did not return, go through getTransaction.
  await mapLimit([...needed.keys()], concurrency, fetch);

  for (const { event, decoded, isCandidate } of candidates) {
    if (!decoded) {
      skipped.not_asset_event++;
      continue;
    }
    if (decoded.kind === "fee") {
      skipped.fee++;
      continue;
    }
    if (!isCandidate) {
      skipped.not_payment_operation++;
      continue;
    }
    const transaction = await fetch(event.txHash as string);
    if (!transaction) {
      skipped.transaction_unavailable++;
      continue;
    }
    const operation = transaction.operations[event.operationIndex];
    if (!operation || operation.type !== "payment") {
      skipped.not_payment_operation++;
      continue;
    }
    const payment = paymentFromEvent(event, operation);
    if (!payment) {
      skipped.operation_mismatch++;
      continue;
    }
    payments.push(payment);
  }

  return { payments, skipped };
}

interface Needed {
  readonly hash: string;
  readonly ledger: number;
  /** 1-based application order, as RPC reports `transactionIndex`. */
  readonly order: number;
}

/** getTransactions returns at most this many transactions per call. */
const SWEEP_MAX = 200;

/**
 * Plan getTransactions calls: per ledger with at least two candidate
 * transactions, fetch exactly the application-order span from the first to
 * the last candidate, split so no call exceeds 200. A ledger with a single
 * candidate stays a getTransaction: a sweep carries ~30 KB of metadata per
 * transaction (testnet, 2026-12-02).
 */
export function sweepJobs(needed: ReadonlyArray<{ ledger: number; order: number }>): Array<{ cursor: string; limit: number }> {
  const byLedger = new Map<number, Set<number>>();
  for (const n of needed) {
    const orders = byLedger.get(n.ledger) ?? new Set<number>();
    orders.add(n.order);
    byLedger.set(n.ledger, orders);
  }
  const jobs: Array<{ cursor: string; limit: number }> = [];
  for (const [ledger, set] of [...byLedger].sort((a, b) => a[0] - b[0])) {
    if (set.size < 2) continue;
    const orders = [...set].sort((a, b) => a - b);
    let from = orders[0] as number;
    let to = from;
    for (const order of orders) {
      if (order - from + 1 > SWEEP_MAX) {
        jobs.push(sweepJob(ledger, from, to));
        from = order;
      }
      to = order;
    }
    jobs.push(sweepJob(ledger, from, to));
  }
  return jobs;
}

function sweepJob(ledger: number, from: number, to: number): { cursor: string; limit: number } {
  // The cursor is exclusive: toid(L, a, 0) - 1 starts at transaction (L, a).
  const cursor = encodeToid({ ledger, transactionOrder: from, operationOrder: 0 }) - 1n;
  return { cursor: cursor.toString(), limit: to - from + 1 };
}

function safeParse(tx: RpcTransaction, passphrase: string): ParsedTransaction | undefined {
  try {
    return parseTransaction(tx, passphrase);
  } catch {
    return undefined;
  }
}

/** The operations of a transaction, in envelope order. */
export interface ParsedTransaction {
  readonly successful: boolean;
  readonly operations: readonly OperationContext[];
}

/** Read the classic operations out of a getTransaction response. */
export function parseTransaction(tx: RpcTransaction, networkPassphrase: string): ParsedTransaction | undefined {
  if (tx.status === "NOT_FOUND" || tx.envelopeXdr === undefined) {
    return undefined;
  }
  const envelope =
    typeof tx.envelopeXdr === "string" ? xdr.TransactionEnvelope.fromXDR(tx.envelopeXdr, "base64") : tx.envelopeXdr;
  let parsed: Transaction | FeeBumpTransaction = TransactionBuilder.fromXDR(envelope, networkPassphrase);
  if (parsed instanceof FeeBumpTransaction) {
    parsed = parsed.innerTransaction;
  }
  const inner = parsed;
  const successful = tx.status === "SUCCESS";

  return {
    successful,
    operations: inner.operations.map((op): OperationContext => {
      const source = splitMuxed(op.source ?? inner.source);
      const base: OperationContext = {
        type: op.type,
        sourceAccount: source.account,
        ...(source.muxed !== undefined ? { sourceAccountMuxed: source.muxed, sourceAccountMuxedId: source.id! } : {}),
        transactionSuccessful: successful,
      };
      if (op.type !== "payment") {
        return base;
      }
      const destination = splitMuxed(op.destination);
      return {
        ...base,
        destination: destination.account,
        ...(destination.muxed !== undefined
          ? { destinationMuxed: destination.muxed, destinationMuxedId: destination.id! }
          : {}),
        amount: parseAmount(op.amount),
      };
    }),
  };
}

/** Split an `M...` address into its `G...` account and 64-bit id. */
function splitMuxed(address: string): { account: string; muxed?: string; id?: string } {
  if (!address.startsWith("M")) {
    return { account: address };
  }
  const muxed = MuxedAccount.fromAddress(address, "0");
  return { account: muxed.baseAccount().accountId(), muxed: address, id: muxed.id() };
}

/** Run `fn` over `items` with at most `limit` calls in flight. */
export async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
