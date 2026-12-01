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
  backend: Pick<RpcBackend, "getTransaction">,
  events: ReadonlyArray<RpcEvent>,
  options: {
    networkPassphrase?: string;
    transactions?: Map<string, Promise<ParsedTransaction | undefined>>;
    /** How many getTransaction calls may run at once. */
    concurrency?: number;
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
  const hashes = [...new Set(candidates.filter((c) => c.isCandidate).map((c) => c.event.txHash as string))];
  await mapLimit(hashes, options.concurrency ?? 8, fetch);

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
async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
