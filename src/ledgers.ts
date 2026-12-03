import { xdr } from "@stellar/stellar-sdk";
import { formatStroops } from "./amount.js";
import type { Link } from "./hal.js";
import { closeTimeOf } from "./root.js";
import { beforeHistory, notFound } from "./errors.js";
import type { PageQuery } from "./query.js";
import { classifyUpstreamError, UpstreamError, type RpcBackend } from "./rpc.js";
import { decodeToid, encodeToid, parseToid } from "./toid.js";

/**
 * Horizon ledger records from getLedgers
 * (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgers).
 *
 * Field names, order and formats follow horizon/ledger_anchor.json and
 * horizon/ledgers_page_asc.json (horizon-testnet 30.0.1):
 *
 * - header fields from `headerXdr`, a `LedgerHeaderHistoryEntry`; Horizon's
 *   `header_xdr` is its `header` (`LedgerHeader`) re-encoded;
 * - transaction and operation counts from `metadataXdr` (`LedgerCloseMeta`):
 *   results for success/failure and operation counts of successful
 *   transactions, the transaction set for `tx_set_operation_count`;
 * - amounts (`total_coins`, `fee_pool`) as bigint stroops through formatStroops.
 */

export interface RawLedger {
  readonly hash: string;
  readonly sequence: number;
  readonly ledgerCloseTime: string;
  readonly headerXdr?: string;
  readonly metadataXdr?: string;
}

export interface HorizonLedgerRecord {
  readonly _links: Record<string, Link>;
  readonly id: string;
  readonly paging_token: string;
  readonly hash: string;
  readonly prev_hash: string;
  readonly sequence: number;
  readonly successful_transaction_count: number;
  readonly failed_transaction_count: number;
  readonly operation_count: number;
  readonly tx_set_operation_count: number;
  readonly closed_at: string;
  readonly total_coins: string;
  readonly fee_pool: string;
  readonly base_fee_in_stroops: number;
  readonly base_reserve_in_stroops: number;
  readonly max_tx_set_size: number;
  readonly protocol_version: number;
  readonly header_xdr: string;
}

type Bytes = { value: Uint8Array };
interface Header {
  ledgerVersion: number;
  previousLedgerHash: Bytes;
  ledgerSeq: number;
  totalCoins: bigint;
  feePool: bigint;
  baseFee: number;
  baseReserve: number;
  maxTxSetSize: number;
  toXDR(format: "base64"): string;
}
type Result = { type: string; results?: readonly unknown[]; innerResultPair?: { result: { result: Result } } };
type Envelope = {
  type: string;
  v0?: { tx: { operations: readonly unknown[] } };
  v1?: { tx: { operations: readonly unknown[] } };
  feeBump?: { tx: { innerTx: { v1: { tx: { operations: readonly unknown[] } } } } };
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function operationsOf(envelope: Envelope): number {
  const tx = envelope.feeBump?.tx.innerTx.v1.tx ?? envelope.v1?.tx ?? envelope.v0?.tx;
  if (!tx) throw new Error("unknown envelope type " + envelope.type);
  return tx.operations.length;
}

/** Every envelope of a (generalized) transaction set, any phase layout. */
function envelopesOf(txSet: Record<string, unknown>): Envelope[] {
  if (txSet.type === undefined && Array.isArray((txSet as { txs?: unknown }).txs)) {
    return (txSet as { txs: Envelope[] }).txs; // TransactionSet (LedgerCloseMeta v0)
  }
  const v1 = (txSet as { v1TxSet?: { phases: Array<Record<string, unknown>> } }).v1TxSet;
  if (!v1) throw new Error("unknown transaction set " + String(txSet.type));
  const out: Envelope[] = [];
  for (const phase of v1.phases) {
    if (phase.type === "v0Components") {
      for (const component of phase.v0Components as Array<{ txsMaybeDiscountedFee: { txs: Envelope[] } }>) {
        out.push(...component.txsMaybeDiscountedFee.txs);
      }
    } else if (phase.type === "parallelTxsComponent") {
      const stages = (phase.parallelTxsComponent as { executionStages: Envelope[][][] }).executionStages;
      for (const stage of stages) for (const cluster of stage) out.push(...cluster);
    } else {
      throw new Error("unknown transaction phase " + String(phase.type));
    }
  }
  return out;
}

/** Counts from the ledger's close meta. */
export function ledgerCounts(metadataXdr: string): {
  successful: number;
  failed: number;
  operations: number;
  txSetOperations: number;
} {
  const meta = xdr.LedgerCloseMeta.fromXDR(metadataXdr, "base64") as unknown as { type: string } & Record<string, unknown>;
  const body = meta[meta.type] as { txSet: Record<string, unknown>; txProcessing: Array<{ result: { result: { result: Result } } }> } | undefined;
  if (!body) throw new Error("unknown LedgerCloseMeta " + meta.type);
  let successful = 0;
  let failed = 0;
  let operations = 0;
  for (const processed of body.txProcessing) {
    let result = processed.result.result.result;
    if (result.type === "txFeeBumpInnerSuccess" || result.type === "txFeeBumpInnerFailed") {
      result = result.innerResultPair!.result.result;
    }
    if (result.type === "txSuccess") {
      successful++;
      operations += result.results!.length;
    } else {
      failed++;
    }
  }
  const txSetOperations = envelopesOf(body.txSet).reduce((sum, e) => sum + operationsOf(e), 0);
  return { successful, failed, operations, txSetOperations };
}

/** A Horizon ledger record. Throws UpstreamError("malformed") when the XDR cannot be decoded. */
export function ledgerRecord(ledger: RawLedger, base: string): HorizonLedgerRecord {
  if (!ledger.headerXdr || !ledger.metadataXdr) {
    throw new UpstreamError("malformed", "getLedgers", "ledger " + ledger.sequence + " without headerXdr or metadataXdr");
  }
  try {
    const entry = xdr.LedgerHeaderHistoryEntry.fromXDR(ledger.headerXdr, "base64") as unknown as { hash: Bytes; header: Header };
    const header = entry.header;
    if (header.ledgerSeq !== ledger.sequence || hex(entry.hash.value) !== ledger.hash) {
      throw new UpstreamError("malformed", "getLedgers", "header does not match ledger " + ledger.sequence);
    }
    const counts = ledgerCounts(ledger.metadataXdr);
    const self = `${base}/ledgers/${ledger.sequence}`;
    return {
      _links: {
        self: { href: self },
        transactions: { href: `${self}/transactions{?cursor,limit,order}`, templated: true },
        operations: { href: `${self}/operations{?cursor,limit,order}`, templated: true },
        payments: { href: `${self}/payments{?cursor,limit,order}`, templated: true },
        effects: { href: `${self}/effects{?cursor,limit,order}`, templated: true },
      },
      id: ledger.hash,
      paging_token: encodeToid({ ledger: ledger.sequence, transactionOrder: 0, operationOrder: 0 }).toString(),
      hash: ledger.hash,
      prev_hash: hex(header.previousLedgerHash.value),
      sequence: ledger.sequence,
      successful_transaction_count: counts.successful,
      failed_transaction_count: counts.failed,
      operation_count: counts.operations,
      tx_set_operation_count: counts.txSetOperations,
      closed_at: closeTimeOf(ledger.ledgerCloseTime),
      total_coins: formatStroops(header.totalCoins),
      fee_pool: formatStroops(header.feePool),
      base_fee_in_stroops: header.baseFee,
      base_reserve_in_stroops: header.baseReserve,
      max_tx_set_size: header.maxTxSetSize,
      protocol_version: header.ledgerVersion,
      header_xdr: header.toXDR("base64"),
    };
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError("malformed", "getLedgers", "undecodable ledger XDR: " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

/** The RPC window, read from a failed or empty getLedgers call when the node is asked again. */
async function windowOf(backend: RpcBackend): Promise<{ oldest: number; latest: number }> {
  const health = await backend.getHealth();
  return { oldest: health.oldestLedger, latest: health.latestLedger };
}

function requireGetLedgers(backend: RpcBackend): NonNullable<RpcBackend["getLedgers"]> {
  if (!backend.getLedgers) {
    throw new UpstreamError("method_unavailable", "getLedgers", "the RPC backend does not implement getLedgers");
  }
  return backend.getLedgers.bind(backend);
}

/** A ledger sequence: a uint32 in decimal, no sign, no leading zeros. */
export function parseLedgerSequence(text: string): number | undefined {
  if (!/^(0|[1-9]\d{0,9})$/.test(text)) return undefined;
  const value = Number(text);
  return value <= 0xffffffff ? value : undefined;
}

/**
 * `GET /ledgers/{sequence}`. Ledgers RPC does not retain are an explicit
 * 410 `before_history` (older than the window) or 404 (not closed yet), never
 * an empty success. A data-lake-backed RPC that serves older ledgers through
 * getLedgers is used as is: the window is consulted only when RPC refuses.
 */
export async function fetchLedger(backend: RpcBackend, sequence: number, base: string): Promise<HorizonLedgerRecord> {
  const getLedgers = requireGetLedgers(backend);
  let page: Awaited<ReturnType<typeof getLedgers>>;
  try {
    page = await getLedgers({ startLedger: sequence, limit: 1 });
  } catch (error) {
    const upstream = classifyUpstreamError("getLedgers", error);
    if (upstream.kind !== "pruned" && !(upstream.kind === "rpc_error" && upstream.code === -32600)) throw upstream;
    const window = await windowOf(backend);
    if (sequence < window.oldest) throw beforeHistory(window.oldest);
    if (sequence > window.latest) throw notFound();
    throw upstream;
  }
  const ledger = page.ledgers[0];
  if (!ledger || ledger.sequence !== sequence) {
    if (sequence > page.latestLedger) throw notFound();
    throw new UpstreamError("malformed", "getLedgers", "asked for ledger " + sequence + ", got " + String(ledger?.sequence));
  }
  return ledgerRecord(ledger as RawLedger, base);
}

/** getLedgers takes at most this many ledgers per call (stellar-rpc `getLedgers` max limit). */
const GET_LEDGERS_MAX = 200;

/**
 * `GET /ledgers`. The paging token is the ledger TOID `(sequence, 0, 0)`;
 * `cursor` is exclusive. RPC pages only ascending, so a descending page reads
 * the ascending span below the cursor and reverses it. A page that would
 * start below the RPC window is a 410, never an empty or silently short page;
 * a descending page that reaches the window's start ends there, and following
 * its `next` link gives the 410.
 */
export async function fetchLedgerPage(
  backend: RpcBackend,
  query: PageQuery,
  base: string,
): Promise<{ records: HorizonLedgerRecord[]; cursors: { self: string; next: string; prev: string } }> {
  const getLedgers = requireGetLedgers(backend);
  const window = await windowOf(backend);
  const after = query.cursor === "" ? undefined : query.cursor === "now" ? "now" : decodeToid(parseToid(query.cursor)).ledger;
  let first: number;
  let last: number;
  if (query.order === "asc") {
    if (after === "now") return emptyPage(query.cursor);
    first = after === undefined ? window.oldest : after + 1;
    if (first < window.oldest) throw beforeHistory(window.oldest);
    last = Math.min(window.latest, first + query.limit - 1);
  } else {
    last = after === undefined || after === "now" ? window.latest : Math.min(window.latest, after - 1);
    if (last < window.oldest) throw beforeHistory(window.oldest);
    first = Math.max(window.oldest, last - query.limit + 1);
  }
  if (first > last) return emptyPage(query.cursor);

  const ledgers: RawLedger[] = [];
  let cursor: string | undefined;
  while (ledgers.length < last - first + 1) {
    const want = Math.min(GET_LEDGERS_MAX, last - first + 1 - ledgers.length);
    let page: Awaited<ReturnType<typeof getLedgers>>;
    try {
      page = await getLedgers(cursor === undefined ? { startLedger: first, limit: want } : { cursor, limit: want });
    } catch (error) {
      const upstream = classifyUpstreamError("getLedgers", error);
      // The window moved between getHealth and getLedgers.
      if (upstream.kind === "pruned") throw beforeHistory(upstream.oldestLedger ?? window.oldest);
      throw upstream;
    }
    for (const ledger of page.ledgers) {
      if (ledger.sequence > last) break;
      if (ledger.sequence !== first + ledgers.length) {
        throw new UpstreamError("malformed", "getLedgers", "expected ledger " + (first + ledgers.length) + ", got " + ledger.sequence);
      }
      ledgers.push(ledger as RawLedger);
    }
    if (page.ledgers.length === 0) {
      throw new UpstreamError("malformed", "getLedgers", "no ledgers from " + (first + ledgers.length) + " although the window ends at " + last);
    }
    cursor = page.cursor;
  }
  const records = ledgers.map((ledger) => ledgerRecord(ledger, base));
  if (query.order === "desc") records.reverse();
  const head = records[0]!;
  const tail = records[records.length - 1]!;
  return {
    records,
    cursors: {
      self: query.cursor === "now" ? encodeToid({ ledger: window.latest + 1, transactionOrder: 0, operationOrder: 0 }).toString() : query.cursor,
      next: tail.paging_token,
      prev: head.paging_token,
    },
  };
}

function emptyPage(cursor: string) {
  return { records: [] as HorizonLedgerRecord[], cursors: { self: cursor, next: cursor, prev: cursor } };
}
