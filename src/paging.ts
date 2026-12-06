import { beforeHistory, unsupportedRecord, upstreamUnavailable } from "./errors.js";
import { paymentFilters, resolvePaymentRecords, type HorizonPaymentRecord, type ResolvedTransaction } from "./payment-records.js";
import type { PageQuery } from "./query.js";
import type { RpcBackend, RpcEvent } from "./rpc.js";
import { decodeToid, encodeToid, parseToid } from "./toid.js";

/**
 * One page of Horizon payments, scanned out of RPC events.
 *
 * Horizon pages by operation TOID in either order. Stellar RPC pages events by
 * its own cursor, ascending only (`order: "desc"` is ignored by RPC 30.0.1), and
 * may return an empty batch with an advanced cursor when a ledger range holds no
 * matching events. So:
 *
 * - ascending pages follow the RPC cursor until `limit` payments are found or
 *   the cursor reaches the latest ledger; an empty batch is not the end;
 * - descending pages scan ledger windows backwards from the cursor, doubling
 *   the window, until `limit` payments are found or the retention window ends;
 * - both stop after a fixed number of RPC calls, and then return what they have
 *   with a `next` cursor at the scan position, so the client can continue.
 *
 * Verified on testnet 2026-12-02: an RPC cursor is exclusive; `cursor` and
 * `endLedger` cannot be combined; `limit` is at most 10 000; an empty scan
 * returns a cursor `<toid>-4294967295`.
 */

export interface PaymentPage {
  readonly records: readonly HorizonPaymentRecord[];
  /** The cursors for the self, next and prev links. */
  readonly cursors: { readonly self: string; readonly next: string; readonly prev: string };
  /** True when the scan stopped on its call or time budget, not on data or the end of history. */
  readonly truncated: boolean;
  /** Which budget cut the scan, when `truncated`. */
  readonly truncatedBy?: "call_budget" | "time_budget";
}

export interface PagingOptions {
  readonly networkPassphrase?: string;
  /** Maximum RPC getEvents calls per page. */
  readonly maxCalls?: number;
  /** Events per getEvents call. */
  readonly eventsPerCall?: number;
  /**
   * First window of a descending scan, in ledgers. Defaults to 1024 for one
   * account (sparse) and 16 for the global feed (about a hundred transfers per
   * ledger on testnet).
   */
  readonly initialWindow?: number;
  /** Batch transaction lookups with getTransactions (default true). */
  readonly batch?: boolean;
  /**
   * Largest descending window, in ledgers. Defaults to 4096 for one account
   * and 10 000 (the RPC maximum) for the global feed. Testnet 2026-12-03: an
   * account getEvents over 8192+ ledgers that hold no match took 1-31 s and
   * sometimes failed; 4096 stayed under ~2.5 s.
   */
  readonly maxWindow?: number;
  /**
   * Wall-clock budget of one page from its first RPC call, in ms (default
   * 15 000); checked before and during every getEvents call. When it runs
   * out, the page ends as `truncated` with `next` at the last fully scanned
   * position: nothing is skipped, the client continues.
   */
  readonly deadlineMs?: number;
  /** Clock for the deadline (tests). */
  readonly now?: () => number;
}

/** A descending window call slower than this stops the window from growing. */
const SLOW_CALL_MS = 2_000;

const RPC_MAX_LIMIT = 10_000;
const MAX_TX = (1 << 20) - 1;
const MAX_OP = (1 << 12) - 1;
/** The index RPC puts in a cursor that marks the end of a scanned range. */
const END_OF_RANGE_INDEX = "4294967295";
/** An event index above any real one, so a cursor sits after a whole operation. */
const AFTER_OPERATION_INDEX = "4294967294";

export async function fetchPaymentPage(
  backend: RpcBackend,
  query: PageQuery,
  account: string | undefined,
  options: PagingOptions = {},
): Promise<PaymentPage> {
  const now = options.now ?? (() => performance.now());
  // The time budget covers the whole page, from its first RPC call.
  const deadline = now() + (options.deadlineMs ?? 15_000);
  const health = await backend.getHealth();
  const filters = paymentFilters(account);
  // The SAC contract ids depend on the network: never assume one.
  const networkPassphrase = options.networkPassphrase ?? (await networkOf(backend));
  // One transaction cache per page: a transaction seen in two RPC batches is fetched once.
  const transactions = new Map<string, Promise<ResolvedTransaction | undefined>>();
  // An operation's events can straddle two batches: one record per operation.
  const seen = new Set<string>();
  const ctx: ScanContext = {
    backend,
    filters,
    health,
    budget: options.maxCalls ?? 20,
    initialWindow: options.initialWindow ?? (account !== undefined ? 1024 : 16),
    maxWindow: Math.min(options.maxWindow ?? (account !== undefined ? 4096 : RPC_MAX_LIMIT), RPC_MAX_LIMIT),
    now,
    deadline,
    stoppedBy: undefined,
    eventsPerCall: Math.min(options.eventsPerCall ?? 1000, RPC_MAX_LIMIT),
    resolve: async (events) => {
      const resolved = await resolvePaymentRecords(backend, events, {
        networkPassphrase,
        ...(account !== undefined ? { participants: [account] } : {}),
        transactions,
        ...(options.batch === false ? { batch: false } : {}),
      });
      // An asset event whose transaction could not be read may be a payment: a
      // page without it would be silently short (ADR-002), so fail instead.
      if (resolved.skipped.transaction_unavailable > 0) {
        throw upstreamUnavailable("getTransaction", "transaction_unavailable");
      }
      // The same for a payment-like operation Port cannot render.
      const first = resolved.unsupported[0];
      if (first !== undefined) {
        throw unsupportedRecord(first.id, first.reason);
      }
      const payments = resolved.records.filter((r) => !seen.has(r.id));
      for (const r of payments) seen.add(r.id);
      return { payments };
    },
  };

  // Resolve the request cursor to an exclusive TOID bound.
  let bound: bigint | undefined;
  let selfCursor = query.cursor;
  if (query.cursor === "now") {
    bound = encodeToid({ ledger: health.latestLedger, transactionOrder: MAX_TX, operationOrder: MAX_OP });
    selfCursor = bound.toString();
  } else if (query.cursor !== "") {
    bound = parseToid(query.cursor);
    const { ledger } = decodeToid(bound);
    if (ledger < health.oldestLedger) {
      throw beforeHistory(health.oldestLedger);
    }
  }

  const scan = query.order === "asc" ? await scanAscending(ctx, bound, query.limit) : await scanDescending(ctx, bound, query.limit);
  const records = scan.records;
  const first = records[0];
  const last = records[records.length - 1];
  return {
    records,
    cursors: {
      self: selfCursor,
      next: last ? last.paging_token : (scan.position ?? selfCursor),
      prev: first ? first.paging_token : selfCursor,
    },
    truncated: scan.truncated,
    ...(scan.truncated ? { truncatedBy: ctx.stoppedBy ?? "call_budget" } : {}),
  };
}

interface ScanContext {
  readonly backend: RpcBackend;
  readonly filters: ReturnType<typeof paymentFilters>;
  readonly health: { latestLedger: number; oldestLedger: number };
  budget: number;
  readonly initialWindow: number;
  readonly maxWindow: number;
  readonly eventsPerCall: number;
  readonly now: () => number;
  readonly deadline: number;
  stoppedBy: "call_budget" | "time_budget" | undefined;
  readonly resolve: (events: readonly RpcEvent[]) => Promise<{ payments: HorizonPaymentRecord[] }>;
}

interface ScanResult {
  readonly records: HorizonPaymentRecord[];
  /** A Horizon cursor at the scan position, for an empty page cut by the budget. */
  readonly position?: string;
  readonly truncated: boolean;
}

/** The ledger of an RPC cursor `<19-digit toid>-<10-digit index>`. */
function cursorLedger(cursor: string): number {
  return decodeToid(BigInt(cursor.split("-")[0] as string)).ledger;
}

/** The Horizon TOID after which a scan that stopped at an RPC cursor resumes. */
function horizonPosition(cursor: string): string {
  const [toid, index] = cursor.split("-") as [string, string];
  const value = BigInt(toid);
  // An end-of-range cursor already names the last TOID of its range; an event
  // cursor names a 0-based operation, which is Horizon's 1-based TOID minus 1.
  return (index === END_OF_RANGE_INDEX ? value : value + 1n).toString();
}

/** The RPC cursor just after every event of the operation with Horizon TOID `toid`. */
export function rpcCursorAfter(toid: bigint): string {
  // Horizon numbers operations from 1, RPC event ids from 0.
  const prefix = toid === 0n ? 0n : toid - 1n;
  return prefix.toString().padStart(19, "0") + "-" + AFTER_OPERATION_INDEX;
}

async function scanAscending(ctx: ScanContext, bound: bigint | undefined, limit: number): Promise<ScanResult> {
  const records: HorizonPaymentRecord[] = [];
  if (bound !== undefined && decodeToid(bound).ledger > ctx.health.latestLedger) {
    return { records, truncated: false };
  }
  let cursor = bound !== undefined ? rpcCursorAfter(bound) : undefined;

  for (;;) {
    const page = await boundedGetEvents(ctx, {
      filters: ctx.filters,
      ...(cursor !== undefined ? { cursor } : { startLedger: ctx.health.oldestLedger }),
      limit: ctx.eventsPerCall,
    });
    if (page === undefined) break;
    records.push(
      ...(await resolveUntil(ctx, page.events, limit - records.length, "oldest-first", (p) =>
        bound === undefined || BigInt(p.paging_token) > bound,
      )),
    );
    if (records.length >= limit) {
      return { records: records.slice(0, limit), truncated: false };
    }
    const atEnd = page.events.length < ctx.eventsPerCall && cursorLedger(page.cursor) >= page.latestLedger;
    if (atEnd || page.cursor === cursor || page.cursor === "") {
      return { records, truncated: false };
    }
    cursor = page.cursor;
  }
  return { records, position: cursor !== undefined ? horizonPosition(cursor) : undefined, truncated: true };
}

async function scanDescending(ctx: ScanContext, bound: bigint | undefined, limit: number): Promise<ScanResult> {
  const { oldestLedger, latestLedger } = ctx.health;
  const upper = bound !== undefined ? Math.min(decodeToid(bound).ledger, latestLedger) : latestLedger;
  let end = upper + 1; // exclusive
  let window = ctx.initialWindow;
  let collected: HorizonPaymentRecord[] = [];

  while (end > oldestLedger) {
    const start = Math.max(oldestLedger, end - window);
    const started = ctx.now();
    const events = await eventsInRange(ctx, start, end);
    if (events === undefined) {
      break; // a budget ran out inside the window; its partial events are dropped
    }
    const slow = ctx.now() - started > SLOW_CALL_MS;
    const inRange = await resolveUntil(ctx, events, limit - collected.length, "newest-first", (p) =>
      bound === undefined || BigInt(p.paging_token) < bound,
    );
    collected = [...inRange, ...collected];
    end = start;
    if (collected.length >= limit) {
      return { records: collected.slice(-limit).reverse(), truncated: false };
    }
    // Empty ranges cost RPC a scan: grow only while calls stay fast.
    if (!slow) window = Math.min(window * 2, ctx.maxWindow);
  }

  const records = collected.reverse();
  if (end <= oldestLedger) {
    return { records, truncated: false };
  }
  // Budget exhausted: resume before the first ledger not yet scanned.
  const position = encodeToid({ ledger: end, transactionOrder: 0, operationOrder: 0 }).toString();
  return { records, position, truncated: true };
}

/**
 * Resolve events in chunks, starting from the end the page is read from, and
 * stop once `need` payments are found. A window can hold hundreds of
 * candidate transactions while a page needs ten: resolving all of them was
 * the main cost of a page (testnet 2026-12-02: 335 lookups for 50 records).
 * Since W06 nearly every asset event needs its transaction (SAC transfers of
 * contract calls are `invoke_host_function` payments), so the first chunk is
 * sized to the page (two events per wanted record, at least 8) and doubles
 * up to 256. Returns the payments in ascending order.
 */
async function resolveUntil(
  ctx: ScanContext,
  events: readonly RpcEvent[],
  need: number,
  direction: "oldest-first" | "newest-first",
  keep: (payment: HorizonPaymentRecord) => boolean,
): Promise<HorizonPaymentRecord[]> {
  let chunk = Math.max(need * 2, 8);
  const grow = () => {
    chunk = Math.min(chunk * 2, Math.max(256, need * 2));
  };
  let found: HorizonPaymentRecord[] = [];
  if (direction === "oldest-first") {
    for (let i = 0; i < events.length && found.length < need; ) {
      const { payments } = await ctx.resolve(events.slice(i, i + chunk));
      found = [...found, ...payments.filter(keep)];
      i += chunk;
      grow();
    }
    return found;
  }
  for (let end = events.length; end > 0 && found.length < need; ) {
    const { payments } = await ctx.resolve(events.slice(Math.max(0, end - chunk), end));
    found = [...payments.filter(keep), ...found];
    end -= chunk;
    grow();
  }
  return found;
}

/** Every matching event with `start <= ledger < end`, or undefined if the budget ran out. */
async function eventsInRange(ctx: ScanContext, start: number, end: number): Promise<RpcEvent[] | undefined> {
  const events: RpcEvent[] = [];
  let cursor: string | undefined;
  for (;;) {
    // RPC refuses a cursor together with a ledger range, so continuation pages
    // drop endLedger and are clipped here.
    const page = await boundedGetEvents(ctx, {
      filters: ctx.filters,
      ...(cursor === undefined ? { startLedger: start, endLedger: end } : { cursor }),
      limit: ctx.eventsPerCall,
    });
    if (page === undefined) {
      return undefined;
    }
    for (const event of page.events) {
      if (event.ledger >= end) {
        return events;
      }
      events.push(event);
    }
    if (page.events.length < ctx.eventsPerCall || page.cursor === cursor || page.cursor === "") {
      return events;
    }
    cursor = page.cursor;
  }
}

/**
 * One getEvents call within the page's call and time budgets, or undefined
 * when a budget ran out (before the call, or while it was in flight: its
 * answer is then not used, so the scan position stays where it was).
 */
async function boundedGetEvents(
  ctx: ScanContext,
  request: Parameters<RpcBackend["getEvents"]>[0],
): Promise<Awaited<ReturnType<RpcBackend["getEvents"]>> | undefined> {
  if (ctx.budget <= 0) {
    ctx.stoppedBy = "call_budget";
    return undefined;
  }
  const left = ctx.deadline - ctx.now();
  if (left <= 0) {
    ctx.stoppedBy = "time_budget";
    return undefined;
  }
  ctx.budget--;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), left);
  });
  const call = ctx.backend.getEvents(request);
  try {
    const page = await Promise.race([call, expired]);
    if (page === undefined) {
      call.catch(() => undefined); // abandoned: a late failure must not surface
      ctx.stoppedBy = "time_budget";
    }
    return page;
  } finally {
    clearTimeout(timer);
  }
}

async function networkOf(backend: RpcBackend): Promise<string> {
  if (!backend.getNetwork) {
    throw upstreamUnavailable("getNetwork", "method_unavailable");
  }
  return (await backend.getNetwork()).passphrase;
}
