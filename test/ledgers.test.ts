import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Networks, xdr } from "@stellar/stellar-sdk";
import { fetchLedgerPage, ledgerRecord, type RawLedger } from "../src/ledgers.js";
import { parsePageQuery } from "../src/query.js";
import { sdkRpcBackend, type RpcBackend } from "../src/rpc.js";
import { createPortServer, PortClient } from "../src/server.js";
import { answer, sdkServer } from "./support/sdk-server.js";

const DIR = join(import.meta.dirname, "fixtures", "testnet", "2026-12-01");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name + ".json"), "utf8"));
const HORIZON = "https://horizon-testnet.stellar.org";
const TYPE = "https://stellar.org/horizon-errors/";
const ANCHOR = load("rpc/getLedgers_anchor").body.result.ledgers[0] as RawLedger;

/**
 * Ledger `sequence` built from the anchor ledger: same metadata, header with
 * the sequence changed and the hash recomputed, so only the anchor itself is
 * real testnet data.
 */
function syntheticLedger(sequence: number): RawLedger {
  if (sequence === ANCHOR.sequence) return ANCHOR;
  const entry = xdr.LedgerHeaderHistoryEntry.fromXDR(ANCHOR.headerXdr!, "base64") as unknown as {
    hash: { value: Uint8Array };
    header: { ledgerSeq: number; toXDR(): Uint8Array };
    toXDR(format: "base64"): string;
  };
  entry.header.ledgerSeq = sequence;
  const hash = createHash("sha256").update(entry.header.toXDR()).digest();
  entry.hash.value = new Uint8Array(hash);
  return { ...ANCHOR, sequence, hash: hash.toString("hex"), headerXdr: entry.toXDR("base64") };
}

/** getLedgers with the documented paging: startLedger or an exclusive cursor (the last sequence returned). */
function ledgerBackend(oldest: number, latest: number, calls: unknown[] = []): RpcBackend {
  return {
    getHealth: async () => ({ oldestLedger: oldest, latestLedger: latest }),
    getLedgers: async (request: { startLedger?: number; cursor?: string; limit: number }) => {
      calls.push(request);
      const start = request.cursor !== undefined ? Number(request.cursor) + 1 : request.startLedger!;
      if (start < oldest || start > latest) {
        throw { code: -32600, message: `start ledger must be between the oldest ledger: ${oldest} and the latest ledger: ${latest}` };
      }
      const ledgers: RawLedger[] = [];
      for (let s = start; s <= latest && ledgers.length < request.limit; s++) ledgers.push(syntheticLedger(s));
      return { ledgers, cursor: String(ledgers.at(-1)!.sequence), latestLedger: latest, oldestLedger: oldest };
    },
  } as unknown as RpcBackend;
}

const query = (q: string) => parsePageQuery(new URLSearchParams(q));

describe("ledger record from testnet fixtures", () => {
  it("reproduces horizon/ledger_anchor from rpc/getLedgers_anchor byte for byte, links included", () => {
    const horizon = load("horizon/ledger_anchor").body;
    expect(JSON.stringify(ledgerRecord(ANCHOR, HORIZON))).toBe(JSON.stringify(horizon));
  });

  it("rejects a header that does not belong to the ledger", () => {
    expect(() => ledgerRecord({ ...ANCHOR, sequence: ANCHOR.sequence + 1 }, HORIZON)).toThrow(expect.objectContaining({ kind: "malformed" }));
    expect(() => ledgerRecord({ ...ANCHOR, metadataXdr: "AAAA" }, HORIZON)).toThrow(expect.objectContaining({ kind: "malformed" }));
  });
});

describe("GET /ledgers paging", () => {
  it("reproduces the links and records of horizon/ledgers_page_asc", async () => {
    const horizon = load("horizon/ledgers_page_asc").body;
    const result = await fetchLedgerPage(ledgerBackend(6028000, 6028207), query("order=asc&limit=3&cursor=25890934738649088"), HORIZON);
    const { page } = await import("../src/hal.js");
    const body = page(HORIZON, "/ledgers", query("order=asc&limit=3&cursor=25890934738649088"), result.records, result.cursors);
    expect(body._links).toEqual(horizon._links);
    expect(JSON.stringify(body._embedded.records[0])).toBe(JSON.stringify(horizon._embedded.records[0]));
    expect(body._embedded.records.map((r) => [r.sequence, r.paging_token])).toEqual(
      horizon._embedded.records.map((r: { sequence: number; paging_token: string }) => [r.sequence, r.paging_token]),
    );
  });

  it("pages descending from the latest ledger and continues from next", async () => {
    const backend = ledgerBackend(100, 110);
    const first = await fetchLedgerPage(backend, query("order=desc&limit=4"), HORIZON);
    expect(first.records.map((r) => r.sequence)).toEqual([110, 109, 108, 107]);
    const second = await fetchLedgerPage(backend, query("order=desc&limit=4&cursor=" + first.cursors.next), HORIZON);
    expect(second.records.map((r) => r.sequence)).toEqual([106, 105, 104, 103]);
  });

  it("starts an ascending page without a cursor at the RPC window, in one getLedgers call", async () => {
    const calls: unknown[] = [];
    const result = await fetchLedgerPage(ledgerBackend(1_000, 2_000, calls), query("limit=3"), HORIZON);
    expect(result.records.map((r) => r.sequence)).toEqual([1_000, 1_001, 1_002]);
    expect(calls).toEqual([{ startLedger: 1_000, limit: 3 }]);
  });

  it("answers 410 for a cursor below the RPC window, in both orders, never an empty page", async () => {
    const backend = ledgerBackend(1_000, 2_000);
    const below = (1_000n << 32n).toString(); // desc from the oldest ledger: everything before it is pruned
    const cursor999 = (999n << 32n).toString();
    await expect(fetchLedgerPage(backend, query("order=asc&cursor=" + cursor999 + "&limit=1"), HORIZON)).resolves.toMatchObject({ records: [{ sequence: 1_000 }] });
    await expect(fetchLedgerPage(backend, query("order=asc&cursor=" + (998n << 32n).toString()), HORIZON)).rejects.toMatchObject({ status: 410 });
    await expect(fetchLedgerPage(backend, query("order=desc&cursor=" + below), HORIZON)).rejects.toMatchObject({ status: 410 });
  });

  it("answers an empty page past the latest ledger, as Horizon does at the head", async () => {
    const result = await fetchLedgerPage(ledgerBackend(1_000, 2_000), query("cursor=" + (2_000n << 32n).toString()), HORIZON);
    expect(result.records).toEqual([]);
  });
});

describe("GET /ledgers/{sequence} and GET /ledgers over HTTP", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(backend: RpcBackend) {
    const http = createPortServer(new PortClient(backend, { networkPassphrase: Networks.TESTNET }), { publicBaseUrl: HORIZON });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    close = () => new Promise((resolve) => http.close(() => resolve()));
    return "http://127.0.0.1:" + (http.address() as AddressInfo).port;
  }

  it("answers the anchor ledger through the SDK adapter with the request RPC was captured with", async () => {
    const requests: unknown[] = [];
    const backend = sdkRpcBackend(sdkServer({ _getLedgers: async (request: never) => (requests.push(request), answer("getLedgers_anchor")) }));
    const url = await serve(backend);
    const res = await fetch(url + "/ledgers/6028204");
    expect(res.status).toBe(200);
    expect((await res.json()) as any).toEqual(load("horizon/ledger_anchor").body);
    expect(requests).toEqual([load("rpc/getLedgers_anchor").request.params]);
  });

  it("answers 410 below the RPC window and 404 above the latest ledger", async () => {
    const url = await serve(ledgerBackend(1_000, 2_000));
    const old = await fetch(url + "/ledgers/999");
    expect(old.status).toBe(410);
    expect(await old.json()).toMatchObject({ type: TYPE + "before_history", extras: { oldest_ledger: "1000" } });
    expect((await fetch(url + "/ledgers/2001")).status).toBe(404);
    expect((await fetch(url + "/ledgers/abc")).status).toBe(404);
    expect((await fetch(url + "/ledgers/4294967296")).status).toBe(404);
  });

  it("serves a HAL page and refuses ledger streaming explicitly", async () => {
    const url = await serve(ledgerBackend(1_000, 2_000));
    const res = await fetch(url + "/ledgers?order=desc&limit=2");
    expect(res.status).toBe(200);
    const body = ((await res.json()) as any);
    expect(body._embedded.records.map((r: { sequence: number }) => r.sequence)).toEqual([2_000, 1_999]);
    expect(body._links.next.href).toBe(`${HORIZON}/ledgers?cursor=${(1_999n << 32n).toString()}&limit=2&order=desc`);
    const stream = await fetch(url + "/ledgers", { headers: { accept: "text/event-stream" } });
    expect(stream.status).toBe(501);
  });

  it("answers 503 when the backend has no getLedgers", async () => {
    const url = await serve({ getHealth: async () => ({ oldestLedger: 1, latestLedger: 2 }) } as unknown as RpcBackend);
    const res = await fetch(url + "/ledgers/1");
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).extras).toEqual({ upstream_method: "getLedgers", reason: "method_unavailable" });
  });
});
