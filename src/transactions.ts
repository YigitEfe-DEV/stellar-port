import { encodeMuxedAccountToAddress, FeeBumpTransaction, SignerKey, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Link } from "./hal.js";
import { beforeHistory } from "./errors.js";
import type { PageQuery } from "./query.js";
import { closeTimeOf } from "./root.js";
import { classifyUpstreamError, UpstreamError, type RpcBackend, type RpcTransaction } from "./rpc.js";
import { decodeToid, encodeToid, parseToid } from "./toid.js";

/**
 * Horizon transaction records from getTransaction / getTransactions (D15).
 *
 * Field names, order and formats follow horizon/transaction_anchor.json and
 * horizon/transactions_in_ledger.json (horizon-testnet 30.0.1). Every value is
 * decoded from the envelope and result XDR the RPC returned; nothing is
 * guessed:
 *
 * - `fee_meta_xdr`: Horizon's fee-processing ledger changes. getTransaction does
 *   not return them (they live in the ledger's `LedgerCloseMeta`, not in
 *   `resultMetaXdr`); the field is omitted and listed in
 *   `port_completeness.unavailable_fields`.
 * - Fee-bump `inner_transaction.hash` needs the network passphrase; without
 *   one the hash is listed as unavailable.
 *
 * Verified against fixtures: v1 envelopes, memo none, time bounds. Fee bump,
 * muxed sources, memos and V2 preconditions follow Horizon's
 * `protocols/horizon` Transaction struct but have no testnet fixture yet.
 */

export interface HorizonTransactionRecord {
  readonly _links: Record<string, Link>;
  readonly id: string;
  readonly paging_token: string;
  readonly successful: boolean;
  readonly hash: string;
  readonly ledger: number;
  readonly created_at: string;
  readonly source_account: string;
  readonly source_account_sequence: string;
  readonly fee_account: string;
  readonly fee_charged: string;
  readonly max_fee: string;
  readonly operation_count: number;
  readonly envelope_xdr: string;
  readonly result_xdr: string;
  readonly memo_type: string;
  readonly signatures: readonly string[];
  readonly port_completeness: { readonly unavailable_fields: readonly string[] };
  readonly [field: string]: unknown;
}

type Bytes = { value: Uint8Array };
export type Muxed = { type: string; ed25519?: Bytes; med25519?: { id: bigint; ed25519: Bytes } };
type Decorated = { signature: Bytes };
type TimeBounds = { minTime: bigint; maxTime: bigint } | null;
interface InnerTx {
  sourceAccount?: Muxed;
  sourceAccountEd25519?: Bytes;
  fee: number;
  seqNum: bigint;
  cond?: { type: string; timeBounds?: TimeBounds; v2?: PreconditionsV2 };
  timeBounds?: TimeBounds;
  memo: { type: string; text?: { bytes: Uint8Array }; id?: bigint; hash?: Bytes; retHash?: Bytes };
  operations: readonly unknown[];
}
interface PreconditionsV2 {
  timeBounds: TimeBounds;
  ledgerBounds: { minLedger: number; maxLedger: number } | null;
  minSeqNum: bigint | null;
  minSeqAge: bigint;
  minSeqLedgerGap: number;
  extraSigners: readonly unknown[];
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function muxedAccount(muxed: Muxed): { account: string; muxed?: string; muxedId?: string } {
  return account(muxed);
}

function account(muxed: Muxed): { account: string; muxed?: string; muxedId?: string } {
  if (muxed.type === "keyTypeMuxedEd25519" && muxed.med25519) {
    return {
      account: StrKey.encodeEd25519PublicKey(Buffer.from(muxed.med25519.ed25519.value)),
      muxed: encodeMuxedAccountToAddress(muxed as never),
      muxedId: muxed.med25519.id.toString(),
    };
  }
  if (!muxed.ed25519) throw new Error("unknown muxed account type " + muxed.type);
  return { account: StrKey.encodeEd25519PublicKey(Buffer.from(muxed.ed25519.value)) };
}

/** `memo_type`, `memo`, `memo_bytes` as Horizon writes them (memo omitted when empty). */
function memoFields(memo: InnerTx["memo"]): Record<string, string> {
  switch (memo.type) {
    case "memoNone":
      return { memo_type: "none" };
    case "memoText": {
      const bytes = memo.text!.bytes;
      const text = Buffer.from(bytes).toString("utf8");
      return { memo_type: "text", ...(text !== "" ? { memo: text } : {}), ...(bytes.length > 0 ? { memo_bytes: base64(bytes) } : {}) };
    }
    case "memoId":
      return { memo_type: "id", memo: memo.id!.toString() };
    case "memoHash":
      return { memo_type: "hash", memo: base64(memo.hash!.value) };
    case "memoReturn":
      return { memo_type: "return", memo: base64(memo.retHash!.value) };
    default:
      throw new Error("unknown memo type " + memo.type);
  }
}

function timebounds(bounds: TimeBounds): Record<string, unknown> {
  if (!bounds) return {};
  // Horizon: min_time always, max_time omitted when 0 (no upper bound).
  return { timebounds: { min_time: bounds.minTime.toString(), ...(bounds.maxTime !== 0n ? { max_time: bounds.maxTime.toString() } : {}) } };
}

function preconditions(tx: InnerTx): Record<string, unknown> | undefined {
  let out: Record<string, unknown>;
  const cond = tx.cond;
  if (!cond) {
    out = timebounds(tx.timeBounds ?? null); // TransactionV0
  } else if (cond.type === "precondNone") {
    out = {};
  } else if (cond.type === "precondTime") {
    out = timebounds(cond.timeBounds ?? null);
  } else if (cond.type === "precondV2" && cond.v2) {
    const v2 = cond.v2;
    out = {
      ...timebounds(v2.timeBounds),
      ...(v2.ledgerBounds
        ? { ledgerbounds: { min_ledger: v2.ledgerBounds.minLedger, ...(v2.ledgerBounds.maxLedger !== 0 ? { max_ledger: v2.ledgerBounds.maxLedger } : {}) } }
        : {}),
      ...(v2.minSeqNum !== null && v2.minSeqNum !== undefined ? { min_account_sequence: v2.minSeqNum.toString() } : {}),
      ...(v2.minSeqAge !== 0n ? { min_account_sequence_age: v2.minSeqAge.toString() } : {}),
      ...(v2.minSeqLedgerGap !== 0 ? { min_account_sequence_ledger_gap: v2.minSeqLedgerGap } : {}),
      ...(v2.extraSigners.length > 0 ? { extra_signers: v2.extraSigners.map((k) => SignerKey.encodeSignerKey(k as never)) } : {}),
    };
  } else {
    throw new Error("unknown preconditions type " + cond.type);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The parts of an envelope a record needs, for v0, v1 and fee-bump envelopes. */
function decodeEnvelope(envelopeXdr: string) {
  const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64") as unknown as {
    type: string;
    v0?: { tx: InnerTx; signatures: Decorated[] };
    v1?: { tx: InnerTx; signatures: Decorated[] };
    feeBump?: { tx: { feeSource: Muxed; fee: bigint; innerTx: { v1: { tx: InnerTx; signatures: Decorated[] } } }; signatures: Decorated[] };
  };
  const sigs = (list: Decorated[]) => list.map((s) => base64(s.signature.value));
  if (envelope.type === "envelopeTypeTxFeeBump" && envelope.feeBump) {
    const outer = envelope.feeBump;
    const inner = outer.tx.innerTx.v1;
    return { tx: inner.tx, signatures: sigs(outer.signatures), maxFee: outer.tx.fee.toString(), feeSource: account(outer.tx.feeSource), feeBump: { innerSignatures: sigs(inner.signatures), innerMaxFee: String(inner.tx.fee) } };
  }
  const v = envelope.type === "envelopeTypeTxV0" ? envelope.v0 : envelope.v1;
  if (!v) throw new Error("unknown envelope type " + envelope.type);
  return { tx: v.tx, signatures: sigs(v.signatures), maxFee: String(v.tx.fee), feeSource: undefined, feeBump: undefined };
}

function rawXdr(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof (value as { toXDR?: unknown }).toXDR === "function") {
    return (value as { toXDR(format: "base64"): string }).toXDR("base64");
  }
  return undefined;
}

/** A Horizon transaction record. Throws UpstreamError("malformed") on XDR it cannot decode. */
export function transactionRecord(tx: RpcTransaction, base: string, networkPassphrase?: string): HorizonTransactionRecord {
  const envelopeXdr = rawXdr(tx.envelopeXdr);
  const resultXdr = rawXdr(tx.resultXdr);
  if (
    tx.status === "NOT_FOUND" ||
    tx.txHash === undefined ||
    tx.ledger === undefined ||
    tx.applicationOrder === undefined ||
    tx.createdAt === undefined ||
    envelopeXdr === undefined ||
    resultXdr === undefined
  ) {
    throw new UpstreamError("malformed", "getTransaction", "transaction without hash, ledger, order, time, envelope or result");
  }
  try {
    const { tx: inner, signatures, maxFee, feeSource, feeBump } = decodeEnvelope(envelopeXdr);
    const result = xdr.TransactionResult.fromXDR(resultXdr, "base64") as unknown as { feeCharged: bigint };
    const source = inner.sourceAccount ? account(inner.sourceAccount) : { account: StrKey.encodeEd25519PublicKey(Buffer.from(inner.sourceAccountEd25519!.value)) };
    const fee = feeSource ?? source;
    const pagingToken = encodeToid({ ledger: tx.ledger, transactionOrder: tx.applicationOrder, operationOrder: 0 }).toString();
    const hash = tx.txHash;
    const unavailable = ["fee_meta_xdr"];
    let innerHash: string | undefined;
    if (feeBump) {
      if (networkPassphrase) {
        const parsed = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase) as FeeBumpTransaction;
        innerHash = Buffer.from(parsed.innerTransaction.hash()).toString("hex");
      } else {
        unavailable.push("inner_transaction.hash");
      }
    }
    const pre = preconditions(inner);
    const self = `${base}/transactions/${hash}`;
    return {
      _links: {
        self: { href: self },
        account: { href: `${base}/accounts/${source.account}` },
        ledger: { href: `${base}/ledgers/${tx.ledger}` },
        operations: { href: `${self}/operations{?cursor,limit,order}`, templated: true },
        effects: { href: `${self}/effects{?cursor,limit,order}`, templated: true },
        precedes: { href: `${base}/transactions?order=asc&cursor=${pagingToken}` },
        succeeds: { href: `${base}/transactions?order=desc&cursor=${pagingToken}` },
        transaction: { href: self },
      },
      id: hash,
      paging_token: pagingToken,
      successful: tx.status === "SUCCESS",
      hash,
      ledger: tx.ledger,
      created_at: closeTimeOf(String(tx.createdAt)),
      source_account: source.account,
      ...(source.muxed !== undefined ? { account_muxed: source.muxed, account_muxed_id: source.muxedId } : {}),
      source_account_sequence: inner.seqNum.toString(),
      fee_account: fee.account,
      ...(fee.muxed !== undefined ? { fee_account_muxed: fee.muxed, fee_account_muxed_id: fee.muxedId } : {}),
      fee_charged: result.feeCharged.toString(),
      max_fee: maxFee,
      operation_count: inner.operations.length,
      envelope_xdr: envelopeXdr,
      result_xdr: resultXdr,
      ...memoFields(inner.memo),
      signatures,
      ...(pre ? { preconditions: pre } : {}),
      ...(feeBump
        ? {
            fee_bump_transaction: { hash, signatures },
            inner_transaction: { ...(innerHash !== undefined ? { hash: innerHash } : {}), signatures: feeBump.innerSignatures, max_fee: feeBump.innerMaxFee },
          }
        : {}),
      port_completeness: { unavailable_fields: unavailable },
    } as unknown as HorizonTransactionRecord;
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError("malformed", "getTransaction", "undecodable transaction XDR: " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

/** getTransactions returns at most this many transactions per call (verified on RPC 30.0.1). */
const GET_TRANSACTIONS_MAX = 200;

export interface TransactionPageOptions {
  readonly includeFailed?: boolean;
  readonly networkPassphrase?: string;
  /** getTransactions calls per page. When it runs out the page ends early with `next` at the scan position. Default 20. */
  readonly maxCalls?: number;
}

type ListedTransaction = RpcTransaction & { txHash: string; ledger: number; applicationOrder: number };

const toidOf = (tx: { ledger: number; applicationOrder: number }) =>
  encodeToid({ ledger: tx.ledger, transactionOrder: tx.applicationOrder, operationOrder: 0 });

/**
 * `GET /transactions`: Horizon paging over getTransactions. The paging token
 * is the transaction TOID `(ledger, applicationOrder, 0)`; `cursor` is
 * exclusive and, being a TOID, is also a valid getTransactions cursor
 * (verified: RPC returns transactions whose TOID is above the cursor).
 * Ascending pages follow RPC cursors; descending pages scan ledger windows
 * backwards (1 ledger first, doubling) because getTransactions has no order.
 * Failed transactions are skipped unless `include_failed`. A cursor below the
 * RPC window, or a descending page with nothing left inside it, is a 410.
 */
export async function fetchTransactionPage(
  backend: RpcBackend,
  query: PageQuery,
  base: string,
  options: TransactionPageOptions = {},
): Promise<{ records: HorizonTransactionRecord[]; cursors: { self: string; next: string; prev: string } }> {
  const health = await backend.getHealth();
  const keep = (tx: ListedTransaction) => options.includeFailed === true || tx.status === "SUCCESS";
  let budget = options.maxCalls ?? 20;
  const call = async (request: { startLedger?: number; cursor?: string; limit: number }) => {
    budget--;
    try {
      return await backend.getTransactions(request);
    } catch (error) {
      const upstream = classifyUpstreamError("getTransactions", error);
      if (upstream.kind === "pruned") throw beforeHistory(upstream.oldestLedger ?? health.oldestLedger);
      throw upstream;
    }
  };
  const bound = query.cursor === "" || query.cursor === "now" ? undefined : parseToid(query.cursor);
  if (bound !== undefined && decodeToid(bound).ledger < health.oldestLedger) {
    throw beforeHistory(health.oldestLedger);
  }
  const selfCursor =
    query.cursor === "now" ? encodeToid({ ledger: health.latestLedger + 1, transactionOrder: 0, operationOrder: 0 }).toString() : query.cursor;

  const picked: ListedTransaction[] = [];
  let scan: string | undefined; // exclusive cursor where an early-ended page stopped

  if (query.order === "asc") {
    if (query.cursor === "now" || (bound !== undefined && decodeToid(bound).ledger > health.latestLedger)) {
      return { records: [], cursors: { self: selfCursor, next: selfCursor, prev: selfCursor } };
    }
    let request: { startLedger?: number; cursor?: string; limit: number } =
      bound === undefined ? { startLedger: health.oldestLedger, limit: GET_TRANSACTIONS_MAX } : { cursor: bound.toString(), limit: GET_TRANSACTIONS_MAX };
    for (;;) {
      if (budget <= 0) {
        scan = request.cursor ?? selfCursor;
        break;
      }
      const page = await call(request);
      for (const tx of page.transactions as ListedTransaction[]) {
        if (keep(tx)) picked.push(tx);
        if (picked.length === query.limit) break;
      }
      if (picked.length === query.limit || page.transactions.length < request.limit) break;
      const last = page.transactions.at(-1) as ListedTransaction;
      request = { cursor: toidOf(last).toString(), limit: GET_TRANSACTIONS_MAX };
    }
  } else {
    let endLedger = bound === undefined ? health.latestLedger : Math.min(health.latestLedger, decodeToid(bound).ledger);
    let below = bound; // exclusive upper TOID
    let width = 1;
    while (picked.length < query.limit && endLedger >= health.oldestLedger) {
      if (budget <= 0) {
        scan = (below ?? encodeToid({ ledger: endLedger + 1, transactionOrder: 0, operationOrder: 0 })).toString();
        break;
      }
      const startLedger = Math.max(health.oldestLedger, endLedger - width + 1);
      const window: ListedTransaction[] = [];
      let truncated = false;
      let request: { startLedger?: number; cursor?: string; limit: number } = { startLedger, limit: GET_TRANSACTIONS_MAX };
      for (;;) {
        const page = await call(request);
        const txs = page.transactions as ListedTransaction[];
        let done = txs.length < request.limit;
        for (const tx of txs) {
          if (tx.ledger > endLedger || (below !== undefined && toidOf(tx) >= below)) {
            done = true;
            break;
          }
          window.push(tx);
        }
        if (done) break;
        if (budget <= 0) {
          // The newest part of this window is unread: stop before it, never skip it.
          truncated = true;
          break;
        }
        request = { cursor: toidOf(txs.at(-1)!).toString(), limit: GET_TRANSACTIONS_MAX };
      }
      if (truncated) {
        scan = (below ?? encodeToid({ ledger: endLedger + 1, transactionOrder: 0, operationOrder: 0 })).toString();
        break;
      }
      for (const tx of window.filter(keep).reverse()) {
        if (picked.length === query.limit) break;
        picked.push(tx);
      }
      below = encodeToid({ ledger: startLedger, transactionOrder: 0, operationOrder: 0 });
      endLedger = startLedger - 1;
      width = Math.min(width * 2, 64);
    }
    if (picked.length === 0 && bound !== undefined && scan === undefined) {
      // Everything before the cursor that RPC retains was read and nothing qualified:
      // older transactions may exist outside the window.
      throw beforeHistory(health.oldestLedger);
    }
  }

  const records = picked.map((tx) => transactionRecord(tx, base, options.networkPassphrase));
  const head = records[0];
  const tail = records.at(-1);
  return {
    records,
    cursors: {
      self: selfCursor,
      next: scan ?? tail?.paging_token ?? selfCursor,
      prev: head?.paging_token ?? selfCursor,
    },
  };
}
