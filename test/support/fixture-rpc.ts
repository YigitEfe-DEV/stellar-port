import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Contract, xdr } from "@stellar/stellar-sdk";
import type { EventFilter, LedgerEntryResult, RpcBackend, RpcEvent, RpcTransaction } from "../../src/rpc.js";

/**
 * An RpcBackend answered only from one captured testnet fixture set
 * (test/fixtures/testnet/<date>/rpc). It knows exactly what was captured and
 * nothing more:
 *
 * - getEvents: the events of the anchor ledger (`getEvents_anchor_ledger`);
 *   other ledgers are reported as empty, so only requests confined to the
 *   anchor ledger are faithful (the golden corpus marks the others unknown);
 * - getTransaction / getTransactions: the anchor ledger's transactions;
 * - getLedgerEntries: the captured account entry; any other key is absent;
 * - getLedgers: the captured anchor ledger only;
 * - getHealth: the captured window.
 *
 * The fixture files are read, never written.
 */
export class FixtureRpc implements RpcBackend {
  readonly calls: string[] = [];
  private readonly events: Array<RpcEvent & { toid: bigint; index: number }>;
  private readonly health: { latestLedger: number; oldestLedger: number };

  constructor(private readonly dir: string) {
    const h = this.load("getHealth").result;
    this.health = { latestLedger: h.latestLedger, oldestLedger: h.oldestLedger };
    this.events = (this.load("getEvents_anchor_ledger").result.events as Array<Record<string, unknown>>).map((raw) => {
      const [toid, index] = String(raw.id).split("-") as [string, string];
      return {
        ...(raw as unknown as RpcEvent),
        contractId: raw.contractId ? new Contract(raw.contractId as string) : undefined,
        topic: ((raw.topic as string[]) ?? []).map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(raw.value as string, "base64"),
        toid: BigInt(toid),
        index: Number(index),
      };
    });
  }

  private load(name: string) {
    return JSON.parse(readFileSync(join(this.dir, "rpc", name + ".json"), "utf8")).body;
  }

  get anchorLedger(): number {
    return this.events[0]?.ledger ?? 0;
  }

  async getHealth() {
    this.calls.push("getHealth");
    return { ...this.health };
  }

  /** Answered from the captured getNetwork / getVersionInfo / getLatestLedger responses. */
  async getNetwork() {
    this.calls.push("getNetwork");
    return this.load("getNetwork").result;
  }

  async getVersionInfo() {
    this.calls.push("getVersionInfo");
    return this.load("getVersionInfo").result;
  }

  async getLatestLedger() {
    this.calls.push("getLatestLedger");
    return this.load("getLatestLedger").result;
  }

  async getEvents(request: Parameters<RpcBackend["getEvents"]>[0]) {
    this.calls.push("getEvents");
    let afterToid = -1n;
    let afterIndex = -1;
    let from: number;
    if (request.cursor !== undefined) {
      if (request.startLedger !== undefined || request.endLedger !== undefined) throw new Error("-32602 cursor with ledger range");
      const [t, i] = request.cursor.split("-") as [string, string];
      afterToid = BigInt(t);
      afterIndex = Number(i);
      from = Number(afterToid >> 32n);
    } else {
      from = request.startLedger ?? this.health.oldestLedger;
      if (from < this.health.oldestLedger || from > this.health.latestLedger) throw new Error("-32600 startLedger must be within the ledger range");
    }
    const to = Math.min(request.endLedger ?? Infinity, this.health.latestLedger + 1);
    const limit = request.limit ?? 100;
    const out: RpcEvent[] = [];
    for (const e of this.events) {
      const after = e.toid > afterToid || (e.toid === afterToid && e.index > afterIndex);
      if (!after || e.ledger < from || e.ledger >= to || !matchesFilters(e, request.filters)) continue;
      const { toid: _t, index: _i, ...event } = e;
      out.push(event);
      if (out.length === limit) return { events: out, cursor: e.id, ...this.health };
    }
    const end = ((BigInt(to - 1) << 32n) | 0xfffffn << 12n | 0xfffn).toString().padStart(19, "0");
    return { events: out, cursor: end + "-4294967295", ...this.health };
  }

  async getTransaction(hash: string): Promise<RpcTransaction> {
    this.calls.push("getTransaction");
    const anchor = this.load("getTransaction_anchor").result as RpcTransaction & { txHash: string };
    if (anchor.txHash === hash) return anchor;
    const page = this.load("getTransactions_anchor").result.transactions as Array<RpcTransaction & { txHash: string }>;
    return page.find((t) => t.txHash === hash) ?? { status: "NOT_FOUND" };
  }

  async getTransactions(request: { startLedger?: number; cursor?: string; limit: number }) {
    this.calls.push("getTransactions");
    type Tx = RpcTransaction & { txHash: string; ledger: number; applicationOrder: number };
    const page = this.load("getTransactions_anchor").result.transactions as Tx[];
    const after = request.cursor !== undefined ? BigInt(request.cursor) : BigInt(request.startLedger ?? 0) << 32n;
    const toid = (t: Tx) => (BigInt(t.ledger) << 32n) | (BigInt(t.applicationOrder) << 12n);
    const txs = page.filter((t) => toid(t) > after).slice(0, request.limit);
    const last = txs.at(-1);
    return { transactions: txs, cursor: last ? (toid(last) + 1n).toString() : (request.cursor ?? "") };
  }

  async getLedgerEntries(...keys: xdr.LedgerKey[]) {
    this.calls.push("getLedgerEntries");
    const result = this.load("getLedgerEntries_account_from").result;
    const wanted = new Set(keys.map((k) => k.toXDR("base64")));
    const entries: LedgerEntryResult[] = (result.entries as Array<Record<string, unknown>>)
      .filter((raw) => wanted.has(raw.key as string))
      .map((raw) => ({
        key: xdr.LedgerKey.fromXDR(raw.key as string, "base64"),
        val: xdr.LedgerEntryData.fromXDR(raw.xdr as string, "base64"),
        lastModifiedLedgerSeq: raw.lastModifiedLedgerSeq as number,
        ...(raw.extXdr ? { ext: xdr.LedgerEntryExt.fromXDR(raw.extXdr as string, "base64") } : {}),
      }));
    return { entries, latestLedger: result.latestLedger as number };
  }

  async getAccountEntry(): Promise<xdr.AccountEntry | null> {
    throw new Error("FixtureRpc: getAccountEntry was not captured");
  }

  async getLedgers(request: { startLedger?: number; cursor?: string; limit: number }) {
    this.calls.push("getLedgers");
    const result = this.load("getLedgers_anchor").result;
    const ledgers = (result.ledgers as Array<{ sequence: number; ledgerCloseTime: string }>).filter(
      (l) => request.startLedger === undefined || l.sequence >= request.startLedger,
    );
    return { ledgers: ledgers.slice(0, request.limit), cursor: "", ...this.health };
  }
}

export function matchesFilters(event: RpcEvent, filters: ReadonlyArray<EventFilter>): boolean {
  if (filters.length === 0) return true;
  const topic = (event.topic ?? []).map((t) => t.toXDR("base64"));
  return filters.some((f) => {
    if (f.type !== undefined && f.type !== event.type) return false;
    if (!f.topics) return true;
    return f.topics.some((pattern) => {
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === "**") return true;
        if (i >= topic.length) return false;
        if (pattern[i] !== "*" && pattern[i] !== topic[i]) return false;
      }
      return pattern.length === topic.length;
    });
  });
}
