import { describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { resolvePayments, sweepJobs } from "../src/payments.js";
import { encodeToid } from "../src/toid.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

const A = keypair(1).publicKey();
const B = keypair(2).publicKey();
const opts = { networkPassphrase: Networks.TESTNET };

const cursorAt = (ledger: number, order: number) =>
  (encodeToid({ ledger, transactionOrder: order, operationOrder: 0 }) - 1n).toString();

describe("sweepJobs", () => {
  it("leaves single-candidate ledgers to getTransaction", () => {
    expect(sweepJobs([{ ledger: 10, order: 3 }, { ledger: 11, order: 1 }])).toEqual([]);
  });

  it("covers exactly the span between the first and last candidate of a ledger", () => {
    expect(
      sweepJobs([
        { ledger: 10, order: 7 },
        { ledger: 10, order: 2 },
        { ledger: 10, order: 7 },
        { ledger: 12, order: 1 },
        { ledger: 12, order: 2 },
      ]),
    ).toEqual([
      { cursor: cursorAt(10, 2), limit: 6 },
      { cursor: cursorAt(12, 1), limit: 2 },
    ]);
  });

  it("never asks for more than 200 transactions in one call", () => {
    const jobs = sweepJobs([1, 150, 200, 201, 450].map((order) => ({ ledger: 5, order })));
    expect(jobs).toEqual([
      { cursor: cursorAt(5, 1), limit: 200 },
      { cursor: cursorAt(5, 201), limit: 1 },
      { cursor: cursorAt(5, 450), limit: 1 },
    ]);
    for (const job of jobs) expect(job.limit).toBeLessThanOrEqual(200);
  });
});

/** A dense ledger: payments at orders 2, 3, 5, 7, 9 among other transactions. */
function dense(): FakeRpc {
  const rpc = new FakeRpc(100, 200);
  rpc.addOtherTransactions(150, [1, 4, 6, 8, 10, 11]);
  [2, 3, 5, 7, 9].forEach((order, i) =>
    rpc.addPaymentTransaction(150, order, [{ from: A, to: B, stroops: BigInt(i + 1) * 10_000_000n }]),
  );
  return rpc;
}

describe("resolvePayments batching", () => {
  it("resolves a dense ledger with one getTransactions call and no getTransaction", async () => {
    const rpc = dense();
    const batched = await resolvePayments(rpc, rpc.events, opts);
    expect(rpc.count("getTransactions")).toBe(1);
    expect(rpc.count("getTransaction")).toBe(0);
    expect(rpc.calls.find((c) => c.method === "getTransactions")?.params).toEqual({ cursor: cursorAt(150, 2), limit: 8 });

    const single = dense();
    const unbatched = await resolvePayments(single, single.events, { ...opts, batch: false });
    expect(single.count("getTransactions")).toBe(0);
    expect(single.count("getTransaction")).toBe(5);
    expect(batched).toEqual(unbatched);
    expect(batched.payments).toHaveLength(5);
  });

  it("keeps getTransaction for ledgers with one candidate", async () => {
    const rpc = new FakeRpc(100, 200);
    rpc.addPaymentTransaction(120, 4, [{ from: A, to: B, stroops: 1n }]);
    rpc.addPaymentTransaction(180, 1, [{ from: B, to: A, stroops: 2n }]);
    const { payments } = await resolvePayments(rpc, rpc.events, opts);
    expect(payments).toHaveLength(2);
    expect(rpc.count("getTransactions")).toBe(0);
    expect(rpc.count("getTransaction")).toBe(2);
  });

  it("falls back to getTransaction when a sweep fails", async () => {
    const rpc = dense();
    rpc.getTransactions = async () => {
      throw new Error("503");
    };
    const { payments } = await resolvePayments(rpc, rpc.events, opts);
    expect(payments).toHaveLength(5);
    expect(rpc.count("getTransaction")).toBe(5);
  });

  it("fetches whatever a short sweep did not return", async () => {
    const rpc = dense();
    const original = rpc.getTransactions.bind(rpc);
    rpc.getTransactions = async (request) => {
      const page = await original(request);
      return { ...page, transactions: page.transactions.slice(0, 3) };
    };
    const { payments } = await resolvePayments(rpc, rpc.events, opts);
    expect(payments).toHaveLength(5);
    // Orders 2 and 3 came from the sweep (orders 2, 3, 4); 5, 7, 9 one by one.
    expect(rpc.calls.filter((c) => c.method === "getTransaction")).toHaveLength(3);
  });

  it("reuses the page cache: a transaction is never looked up twice", async () => {
    const rpc = dense();
    const transactions = new Map();
    await resolvePayments(rpc, rpc.events.slice(0, 2), { ...opts, transactions });
    const before = rpc.calls.length;
    await resolvePayments(rpc, rpc.events.slice(0, 2), { ...opts, transactions });
    expect(rpc.calls.length).toBe(before);
  });
});
