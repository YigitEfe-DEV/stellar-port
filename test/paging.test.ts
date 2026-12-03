import { describe, expect, it } from "vitest";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import type { HorizonPayment } from "../src/horizon.js";
import { fetchPaymentPage, rpcCursorAfter } from "../src/paging.js";
import type { PageQuery } from "../src/query.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

const A = keypair(1).publicKey();
const B = keypair(2).publicKey();
const C = keypair(3).publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const opts = { networkPassphrase: Networks.TESTNET };

const q = (over: Partial<PageQuery> = {}): PageQuery => ({ cursor: "", limit: 10, order: "asc", ...over });

/**
 * 12 payments spread over 150 000 ledgers, with one multi-operation
 * transaction and one custom-token (SEP-41, non-SAC) contract transfer that
 * must never appear.
 */
function seeded(): { rpc: FakeRpc; ids: string[] } {
  const rpc = new FakeRpc(1_000, 151_000);
  const ledgers = [1_000, 1_001, 1_001, 5_000, 30_000, 30_000, 60_123, 100_000, 120_000, 150_999];
  ledgers.forEach((ledger, i) => {
    rpc.addPaymentTransaction(ledger, i + 1, [{ from: i % 2 ? A : B, to: i % 2 ? B : A, stroops: BigInt(i + 1) * 10_000_000n }]);
  });
  // One transaction with two payments: TOIDs differ only in the operation.
  rpc.addPaymentTransaction(70_000, 3, [
    { from: A, to: C, stroops: 1n },
    { from: A, to: B, stroops: 2n },
  ]);
  rpc.addContractTransfer(80_000, 1, CONTRACT, A, 5n);
  const ids = rpc.events
    .filter((e) => e.txHash !== "cd".repeat(32))
    .map((e) => (e.toid + 1n).toString());
  return { rpc, ids };
}

async function walk(rpc: FakeRpc, query: PageQuery, account?: string): Promise<string[]> {
  const seen: string[] = [];
  let cursor = query.cursor;
  for (let i = 0; i < 50; i++) {
    const page = await fetchPaymentPage(rpc, { ...query, cursor }, account, opts);
    if (page.records.length === 0 && !page.truncated) return seen;
    seen.push(...page.records.map((r) => r.id));
    cursor = page.cursors.next;
  }
  throw new Error("walk did not terminate");
}

describe("fetchPaymentPage", () => {
  it("walks every payment ascending through next cursors, across sparse ranges", async () => {
    const { rpc, ids } = seeded();
    expect(await walk(rpc, q({ limit: 3 }))).toEqual(ids);
  });

  it("walks every payment descending through next cursors", async () => {
    const { rpc, ids } = seeded();
    expect(await walk(rpc, q({ limit: 4, order: "desc" }))).toEqual([...ids].reverse());
  });

  it("returns the oldest page first and links next/prev to the edge records", async () => {
    const { rpc, ids } = seeded();
    const page = await fetchPaymentPage(rpc, q({ limit: 2 }), undefined, opts);
    expect(page.records.map((r) => r.id)).toEqual(ids.slice(0, 2));
    expect(page.cursors).toEqual({ self: "", next: ids[1], prev: ids[0] });
  });

  it("treats the cursor as exclusive in both directions", async () => {
    const { rpc, ids } = seeded();
    const asc = await fetchPaymentPage(rpc, q({ cursor: ids[4], limit: 2 }), undefined, opts);
    expect(asc.records.map((r) => r.id)).toEqual(ids.slice(5, 7));
    const desc = await fetchPaymentPage(rpc, q({ cursor: ids[4], limit: 2, order: "desc" }), undefined, opts);
    expect(desc.records.map((r) => r.id)).toEqual([ids[3], ids[2]]);
  });

  it("does not skip the second payment of a multi-operation transaction", async () => {
    const { rpc } = seeded();
    const all = await walk(rpc, q({ limit: 200 }));
    const multi = all.filter((id) => BigInt(id) >> 32n === 70_000n);
    expect(multi).toHaveLength(2);
    const after = await fetchPaymentPage(rpc, q({ cursor: multi[0], limit: 1 }), undefined, opts);
    expect(after.records[0]?.id).toBe(multi[1]);
  });

  it("filters on an account as sender or recipient", async () => {
    const { rpc } = seeded();
    const page = await fetchPaymentPage(rpc, q({ limit: 200 }), C, opts);
    expect(page.records).toHaveLength(1);
    expect(page.records[0]).toMatchObject({ from: A, to: C, amount: "0.0000001" });
  });

  it("never fetches the transaction of a contract transfer", async () => {
    const { rpc } = seeded();
    await walk(rpc, q({ limit: 200 }));
    const fetched = rpc.calls.filter((c) => c.method === "getTransaction").map((c) => c.params);
    expect(fetched).not.toContain("cd".repeat(32));
  });

  it("answers 410 for a cursor older than the retention window", async () => {
    const { rpc } = seeded();
    await expect(fetchPaymentPage(rpc, q({ cursor: "1" }), undefined, opts)).rejects.toMatchObject({
      status: 410,
      problem: { type: "https://stellar.org/horizon-errors/before_history" },
    });
  });

  it("returns an empty page at `now` with the resolved cursor in every link", async () => {
    const { rpc } = seeded();
    const page = await fetchPaymentPage(rpc, q({ cursor: "now" }), undefined, opts);
    expect(page.records).toEqual([]);
    const resolved = ((151_000n << 32n) | 0xfffffn << 12n | 4095n).toString();
    expect(page.cursors).toEqual({ self: resolved, next: resolved, prev: resolved });
  });

  it("returns an empty page past the newest payment, reusing the request cursor", async () => {
    const { rpc, ids } = seeded();
    const last = ids[ids.length - 1] as string;
    const page = await fetchPaymentPage(rpc, q({ cursor: last }), undefined, opts);
    expect(page.records).toEqual([]);
    expect(page.truncated).toBe(false);
    expect(page.cursors.next).toBe(last);
  });

  it("stops on its call budget with a resumable cursor and loses nothing", async () => {
    const { rpc, ids } = seeded();
    rpc.window = 1_000; // 150 calls to cover the range ascending
    const seen: string[] = [];
    let cursor = "";
    let truncatedPages = 0;
    for (let i = 0; i < 100; i++) {
      const page = await fetchPaymentPage(rpc, q({ cursor, limit: 5 }), undefined, { ...opts, maxCalls: 7 });
      truncatedPages += page.truncated ? 1 : 0;
      seen.push(...page.records.map((r: HorizonPayment) => r.id));
      if (!page.truncated && page.records.length === 0) break;
      cursor = page.cursors.next;
    }
    expect(truncatedPages).toBeGreaterThan(0);
    expect(seen).toEqual(ids);
  });

  it("descending with a budget also resumes without loss", async () => {
    const { rpc, ids } = seeded();
    // Every seeded payment involves A, so the account feed is the whole list.
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 100; i++) {
      const page = await fetchPaymentPage(rpc, q({ cursor, limit: 3, order: "desc" }), A, { ...opts, maxCalls: 3 });
      seen.push(...page.records.map((r) => r.id));
      if (!page.truncated && page.records.length === 0) break;
      cursor = page.cursors.next;
    }
    expect(seen).toEqual([...ids].reverse());
  });

  it("clips continuation pages to the descending window when RPC truncates", async () => {
    const { rpc, ids } = seeded();
    const page = await fetchPaymentPage(rpc, q({ limit: 200, order: "desc" }), undefined, { ...opts, eventsPerCall: 1, maxCalls: 1000 });
    expect(page.records.map((r) => r.id)).toEqual([...ids].reverse());
  });

  it("never combines a cursor with a ledger range", async () => {
    const { rpc } = seeded();
    await walk(rpc, q({ limit: 2, order: "desc" }));
    await walk(rpc, q({ limit: 2 }));
    for (const call of rpc.calls.filter((c) => c.method === "getEvents")) {
      const p = call.params as { cursor?: string; startLedger?: number; endLedger?: number };
      expect(p.cursor !== undefined && (p.startLedger !== undefined || p.endLedger !== undefined)).toBe(false);
    }
  });
});

describe("lookup cost", () => {
  it("resolves only as much of a window as the page needs", async () => {
    // 300 payments, one per ledger: no sweep possible, every candidate costs a getTransaction.
    const rpc = new FakeRpc(1_000, 1_400);
    for (let i = 0; i < 300; i++) {
      rpc.addPaymentTransaction(1_001 + i, 1, [{ from: A, to: B, stroops: 1n }]);
    }
    const desc = await fetchPaymentPage(rpc, q({ limit: 5, order: "desc" }), A, opts);
    expect(desc.records).toHaveLength(5);
    expect(rpc.count("getTransaction")).toBeLessThanOrEqual(64);

    const before = rpc.count("getTransaction");
    const asc = await fetchPaymentPage(rpc, q({ limit: 5 }), A, opts);
    expect(asc.records).toHaveLength(5);
    expect(rpc.count("getTransaction") - before).toBeLessThanOrEqual(64);
  });
});

describe("rpcCursorAfter", () => {
  it("sits after every event of the Horizon operation", () => {
    // Horizon 25890939033620481 = ledger 6028204, tx 1, op 1 → RPC prefix ...620480.
    expect(rpcCursorAfter(25890939033620481n)).toBe("0025890939033620480-4294967294");
  });
});
