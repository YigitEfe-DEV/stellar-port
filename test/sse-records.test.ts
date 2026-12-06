import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Contract, Networks, xdr } from "@stellar/stellar-sdk";
import { withPaymentLinks } from "../src/hal.js";
import type { HorizonPaymentRecord } from "../src/payment-records.js";
import type { RpcBackend, RpcEvent, RpcTransaction } from "../src/rpc.js";
import { createPaymentStream } from "../src/sse.js";
import { createPortServer, PortClient } from "../src/server.js";
import { encodeToid } from "../src/toid.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";
import { matchesFilters } from "./support/fixture-rpc.js";

/**
 * D20: the payment stream carries every payment-like operation Horizon lists
 * in `/payments`, not only the classic `payment` operations.
 *
 * Evidence: the testnet capture of 2026-12-03 (Horizon `/ledgers/{L}/payments`
 * next to the RPC events and transactions of the same ledger), the same set
 * the REST page is checked against in payment-records.test.ts.
 */

const DIR = join(import.meta.dirname, "fixtures", "testnet", "2026-12-03");
const load = (path: string) => JSON.parse(readFileSync(join(DIR, path), "utf8"));
const HORIZON = "https://horizon-testnet.stellar.org";

const ledgers = readdirSync(join(DIR, "horizon"))
  .map((f) => /^payments_ledger_(\d+)\.json$/.exec(f)?.[1])
  .filter((x): x is string => x !== undefined)
  .map(Number)
  .sort((a, b) => a - b);

function parse(raw: Record<string, unknown>): RpcEvent {
  return {
    ...(raw as unknown as RpcEvent),
    contractId: raw.contractId ? new Contract(raw.contractId as string) : undefined,
    topic: ((raw.topic as string[]) ?? []).map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(raw.value as string, "base64"),
  };
}

/**
 * An RPC backend that answers the captured events of one ledger, once, and
 * an empty page afterwards. The stream polls, so the second poll must find
 * nothing new.
 */
function ledgerBackend(ledger: number): RpcBackend {
  const events = (load(`rpc/getEvents_ledger_${ledger}.json`).body.result.events as Array<Record<string, unknown>>).map(parse);
  const txs = new Map<string, RpcTransaction>();
  for (const call of load(`rpc/getTransaction_ledger_${ledger}.json`).calls) {
    txs.set(call.request.params.hash, call.body.result);
  }
  let served = false;
  return {
    async getEvents(request) {
      const page = served ? [] : events.filter((event) => matchesFilters(event, request.filters));
      served = true;
      return { events: page, cursor: "0-0", latestLedger: ledger, oldestLedger: ledger };
    },
    async getTransaction(hash: string) {
      return txs.get(hash) ?? { status: "NOT_FOUND" };
    },
    async getTransactions() {
      return { transactions: [], cursor: "" };
    },
    async getLedgerEntries() {
      return { entries: [], latestLedger: ledger };
    },
    async getAccountEntry() {
      return null;
    },
    async getHealth() {
      return { latestLedger: ledger, oldestLedger: ledger };
    },
  };
}

/** Collect the records of a stream, then stop it. */
async function collect(stream: ReturnType<typeof createPaymentStream>, count: number): Promise<HorizonPaymentRecord[]> {
  const records: HorizonPaymentRecord[] = [];
  for await (const record of stream) {
    records.push(record);
    if (records.length >= count) break;
  }
  stream.close();
  return records;
}

describe("payment stream records (D20)", () => {
  it.each(ledgers)("streams the records Horizon lists for ledger %i", async (ledger) => {
    const horizon = load(`horizon/payments_ledger_${ledger}.json`).body._embedded.records as Array<Record<string, unknown>>;
    const stream = createPaymentStream(ledgerBackend(ledger), {
      startLedger: ledger,
      networkPassphrase: Networks.TESTNET,
      pollIntervalMs: 1,
    });
    const records = await collect(stream, horizon.length);
    expect(records.map((r) => withPaymentLinks(HORIZON, r))).toEqual(horizon);
  });

  it("carries the payment-like operations the classic resolver skipped", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.addMergeTransaction(1_020, 1, A, B, 5_000_000n);
    const stream = createPaymentStream(rpc, { startLedger: 1_010, networkPassphrase: Networks.TESTNET, pollIntervalMs: 1 });
    const records = await collect(stream, 2);
    expect(records.map((r) => r.type)).toEqual(["payment", "account_merge"]);
    expect(records[1]).toMatchObject({ account: A, into: B, type_i: 8 });
  });

  it("an account feed carries the operations of that account only", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    const C = keypair(3).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.addMergeTransaction(1_020, 1, B, A, 5_000_000n);
    rpc.addPaymentTransaction(1_030, 1, [{ from: B, to: C, stroops: 1n }]);
    const stream = createPaymentStream(rpc, {
      accounts: [A],
      startLedger: 1_010,
      networkPassphrase: Networks.TESTNET,
      pollIntervalMs: 1,
    });
    const records = await collect(stream, 2);
    expect(records.map((r) => r.type)).toEqual(["payment", "account_merge"]);
  });

  it("never repeats a record the stream reads twice", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    const real = rpc.getEvents.bind(rpc);
    let first: Awaited<ReturnType<typeof rpc.getEvents>> | undefined;
    let polls = 0;
    rpc.getEvents = async (request) => {
      // The same batch again: the record must not be streamed twice.
      polls++;
      first ??= await real(request);
      return first;
    };
    const stream = createPaymentStream(rpc, { startLedger: 1_010, networkPassphrase: Networks.TESTNET, pollIntervalMs: 1 });
    const iterator = stream[Symbol.asyncIterator]();
    const firstRecord = await iterator.next();
    expect(firstRecord.value?.type).toBe("payment");
    // The second poll answers the same batch again: no second record.
    const secondResult = await Promise.race([
      iterator.next(),
      new Promise<IteratorResult<HorizonPaymentRecord>>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 250)),
    ]);
    expect(secondResult.done).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(2);
    stream.close();
  });

  it("fails the stream when a transaction cannot be read", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.getTransactions = async () => {
      throw new Error("no sweep on this node");
    };
    rpc.getTransaction = async () => ({ status: "NOT_FOUND" });
    const stream = createPaymentStream(rpc, { startLedger: 1_010, networkPassphrase: Networks.TESTNET, pollIntervalMs: 1 });
    const error = await (async () => {
      for await (const _ of stream) void _;
    })().catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 503,
      problem: {
        type: "https://stellar.org/horizon-errors/upstream_unavailable",
        extras: { upstream_method: "getTransaction", reason: "transaction_unavailable" },
      },
    });
  });
});

describe("payment stream frames", () => {
  it("writes every record as a payment frame with the links of the REST record", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.addMergeTransaction(1_020, 1, A, B, 5_000_000n);
    const client = new PortClient(rpc, { networkPassphrase: Networks.TESTNET });
    const server = createPortServer(client, { publicBaseUrl: "https://port.example.com" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const url = "http://127.0.0.1:" + port;
    try {
      const rest = (await (await fetch(url + "/payments?order=asc&limit=10")).json()) as {
        _embedded: { records: Array<Record<string, unknown>> };
      };
      const before = encodeToid({ ledger: 1_009, transactionOrder: 0, operationOrder: 0 }).toString();
      const response = await fetch(url + "/payments?cursor=" + before, { headers: { accept: "text/event-stream" } });
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const frames = await readFrames(response, rest._embedded.records.length);
      expect(frames).toHaveLength(2);
      for (const [index, frame] of frames.entries()) {
        const record = rest._embedded.records[index];
        expect(frame.startsWith("id: " + record?.paging_token + "\nevent: payment\n")).toBe(true);
        const data = JSON.parse(frame.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
        expect(data).toEqual(record);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/** Read the record frames of an event stream, until `count` of them arrived. */
async function readFrames(response: Response, count: number): Promise<string[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: string[] = [];
  while (frames.length < count) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (frame.startsWith("id: ")) frames.push(frame);
      index = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel().catch(() => undefined);
  return frames;
}
