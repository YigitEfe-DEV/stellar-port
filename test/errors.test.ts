import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { problemOf } from "../src/errors.js";
import { UpstreamError } from "../src/rpc.js";
import { createPortServer, outOfProfileRoute, PortClient } from "../src/server.js";
import { createPaymentStream } from "../src/sse.js";
import { encodeToid } from "../src/toid.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

const A = keypair(1).publicKey();
const B = keypair(2).publicKey();
const TYPE = "https://stellar.org/horizon-errors/";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(rpc: FakeRpc): Promise<string> {
  const server = createPortServer(new PortClient(rpc, { networkPassphrase: Networks.TESTNET }), { publicBaseUrl: "https://port.example.com" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise((resolve) => server.close(() => resolve()));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
const pruned = { code: -32600, message: "startLedger must be within the ledger range: 5907250 - 6028209" };

describe("unsupported_endpoint", () => {
  it.each([
    ["/offers", "/offers"],
    ["/offers/12", "/offers"],
    ["/trades", "/trades"],
    ["/effects", "/effects"],
    ["/operations/25890939033620481", "/operations"],
    ["/liquidity_pools", "/liquidity_pools"],
    ["/claimable_balances", "/claimable_balances"],
    ["/assets", "/assets"],
    ["/order_book", "/order_book"],
    ["/paths/strict-send", "/paths"],
    ["/fee_stats", "/fee_stats"],
    [`/accounts/${A}/effects`, "/accounts/{id}/effects"],
  ])("answers %s with a documented 501, never an empty page", async (path, endpoint) => {
    const url = await serve(new FakeRpc(1, 2));
    const res = await fetch(url + path);
    expect(res.status).toBe(501);
    expect(res.headers.get("content-type")).toBe("application/problem+json; charset=utf-8");
    expect((await res.json()) as any).toMatchObject({
      type: TYPE + "unsupported_endpoint",
      title: "Unsupported Endpoint",
      status: 501,
      extras: { endpoint, reason: "outside the Port compatibility profile" },
    });
  });

  it("keeps unknown paths a 404", async () => {
    expect(outOfProfileRoute("/nothing")).toBeUndefined();
    const url = await serve(new FakeRpc(1, 2));
    expect((await fetch(url + "/nothing")).status).toBe(404);
  });

  it("refuses every write: Port is read only", async () => {
    const url = await serve(new FakeRpc(1, 2));
    const res = await fetch(url + "/transactions", { method: "POST", body: "tx=AAAA" });
    expect(res.status).toBe(501);
    expect(((await res.json()) as any).extras).toEqual({ endpoint: "POST /transactions", reason: "Port is read only" });
  });
});

describe("upstream_unavailable", () => {
  it("answers 503 when the RPC node is down", async () => {
    const rpc = new FakeRpc(1, 2);
    rpc.getHealth = async () => {
      throw new UpstreamError("unavailable", "getHealth", "connect ECONNREFUSED");
    };
    const url = await serve(rpc);
    const res = await fetch(url + "/");
    expect(res.status).toBe(503);
    expect((await res.json()) as any).toEqual({
      type: TYPE + "upstream_unavailable",
      title: "Upstream Unavailable",
      status: 503,
      detail: "The Stellar RPC node behind this Port instance could not answer the request. Retry later.",
      extras: { upstream_method: "getHealth", reason: "unavailable" },
    });
  });

  it("maps an unclassified transport error, a pruned range and an RPC error", () => {
    expect(problemOf(new UpstreamError("timeout", "getEvents", "slow"))).toMatchObject({ status: 503, extras: { reason: "timeout" } });
    expect(problemOf(new UpstreamError("pruned", "getEvents", pruned.message, { code: -32600, oldestLedger: 5907250 }))).toMatchObject({
      status: 410,
      type: TYPE + "before_history",
      extras: { oldest_ledger: "5907250" },
    });
    expect(problemOf(new UpstreamError("rpc_error", "getEvents", "bad", { code: -32602 }))).toMatchObject({ status: 500 });
  });

  it("fails a payment page whose transaction cannot be read instead of returning it short", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    rpc.addPaymentTransaction(1_000, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.getTransaction = async () => {
      throw refused();
    };
    rpc.getTransactions = async () => {
      throw refused();
    };
    const url = await serve(rpc);
    const res = await fetch(url + "/payments");
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).extras).toEqual({ upstream_method: "getTransaction", reason: "transaction_unavailable" });
  });
});

describe("stream errors (D17)", () => {
  it("ends the SSE stream with an error frame when the cursor is pruned upstream", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    rpc.getEvents = async () => {
      throw pruned;
    };
    const url = await serve(rpc);
    const res = await fetch(url + "/payments", { headers: { accept: "text/event-stream" } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.startsWith("event: error\ndata: ")).toBe(true);
    const problem = JSON.parse(text.slice("event: error\ndata: ".length));
    expect(problem).toMatchObject({ status: 410, type: TYPE + "before_history", extras: { oldest_ledger: "5907250" } });
  });

  it("answers 410 before opening a stream from a cursor below the RPC window", async () => {
    const url = await serve(new FakeRpc(1_000, 2_000));
    const cursor = encodeToid({ ledger: 999, transactionOrder: 1, operationOrder: 1 }).toString();
    const res = await fetch(url + "/payments?cursor=" + cursor, { headers: { accept: "text/event-stream" } });
    expect(res.status).toBe(410);
    expect(((await res.json()) as any).type).toBe(TYPE + "before_history");
  });

  it("retries transient failures a bounded number of times, then fails", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    let calls = 0;
    rpc.getEvents = async () => {
      calls++;
      throw refused();
    };
    const stream = createPaymentStream(rpc, { startLedger: 1_000, pollIntervalMs: 1, maxConsecutiveErrors: 3 });
    const error = await (async () => {
      for await (const _ of stream) void _;
    })().catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "unavailable", method: "getEvents" });
    expect(calls).toBe(4);
  });

  it("recovers from a transient failure and keeps streaming", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    rpc.addPaymentTransaction(1_000, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    const real = rpc.getEvents.bind(rpc);
    let calls = 0;
    rpc.getEvents = async (request) => {
      if (calls++ === 0) throw refused();
      return real(request);
    };
    const stream = createPaymentStream(rpc, { startLedger: 1_000, pollIntervalMs: 1 });
    for await (const payment of stream) {
      expect(payment).toMatchObject({ type: "payment", amount: "1.0000000" });
      stream.close();
    }
    expect(calls).toBe(2);
  });
});
