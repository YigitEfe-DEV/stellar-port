import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Account, Asset, Keypair, Memo, MuxedAccount, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { sdkRpcBackend, type RpcBackend, type RpcTransaction } from "../src/rpc.js";
import { createPortServer, PortClient } from "../src/server.js";
import { transactionRecord } from "../src/transactions.js";
import { answer, sdkServer } from "./support/sdk-server.js";

const DIR = join(import.meta.dirname, "fixtures", "testnet", "2026-12-01");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name + ".json"), "utf8"));
const HORIZON = "https://horizon-testnet.stellar.org";

/** Horizon's record without the one field getTransaction cannot supply. */
function expected(record: Record<string, unknown>): Record<string, unknown> {
  const { fee_meta_xdr: _omitted, ...rest } = record;
  return rest;
}
function actual(record: Record<string, unknown>): Record<string, unknown> {
  const { port_completeness, ...rest } = record;
  expect(port_completeness).toEqual({ unavailable_fields: ["fee_meta_xdr"] });
  return rest;
}

describe("transaction record from testnet fixtures (D15)", () => {
  it("reproduces horizon/transaction_anchor from rpc/getTransaction_anchor, field by field and in order", () => {
    const rpc = load("rpc/getTransaction_anchor").body.result as RpcTransaction;
    const horizon = load("horizon/transaction_anchor").body;
    const record = actual(transactionRecord(rpc, HORIZON, Networks.TESTNET) as unknown as Record<string, unknown>);
    expect(record).toEqual(expected(horizon));
    expect(Object.keys(record)).toEqual(Object.keys(expected(horizon)));
    expect(JSON.stringify(record)).toBe(JSON.stringify(expected(horizon)));
  });

  it("reproduces the ten successful records of horizon/transactions_in_ledger from rpc/getTransactions_anchor", () => {
    const rpc = load("rpc/getTransactions_anchor").body.result.transactions as RpcTransaction[];
    const horizon = load("horizon/transactions_in_ledger").body._embedded.records as Record<string, unknown>[];
    const successful = rpc.filter((t) => t.status === "SUCCESS").slice(0, horizon.length);
    expect(successful).toHaveLength(10);
    successful.forEach((tx, i) => {
      const record = actual(transactionRecord(tx, HORIZON, Networks.TESTNET) as unknown as Record<string, unknown>);
      expect(JSON.stringify(record)).toBe(JSON.stringify(expected(horizon[i]!)));
    });
  });

  it("marks a failed transaction unsuccessful and keeps the fee it was charged", () => {
    const failed = (load("rpc/getTransactions_anchor").body.result.transactions as RpcTransaction[]).find((t) => t.status === "FAILED")!;
    const record = transactionRecord(failed, HORIZON, Networks.TESTNET);
    expect(record.successful).toBe(false);
    expect(record.paging_token).toBe("25890939033624576");
    expect(BigInt(record.fee_charged) > 0n).toBe(true);
  });

  it("rejects undecodable XDR as a malformed upstream answer", () => {
    const rpc = { ...load("rpc/getTransaction_anchor").body.result, envelopeXdr: "AAAA" } as RpcTransaction;
    expect(() => transactionRecord(rpc, HORIZON)).toThrow(expect.objectContaining({ kind: "malformed" }));
  });
});

describe("transaction record shapes without a fixture (synthetic)", () => {
  it("decodes a fee bump with a muxed inner source, a text memo and V2 preconditions", () => {
    const kp = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
    const muxed = new MuxedAccount(new Account(kp.publicKey(), "5"), "42");
    const inner = new TransactionBuilder(muxed, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
      ledgerbounds: { minLedger: 5, maxLedger: 0 },
      minAccountSequence: "7",
      minAccountSequenceAge: 9n,
      minAccountSequenceLedgerGap: 3,
      extraSigners: [kp.publicKey()],
    })
      .addOperation(Operation.payment({ destination: kp.publicKey(), asset: Asset.native(), amount: "1" }))
      .addMemo(Memo.text("hé"))
      .setTimeout(0)
      .build();
    inner.sign(kp);
    const bump = TransactionBuilder.buildFeeBumpTransaction(kp, "200", inner, Networks.TESTNET);
    bump.sign(kp);
    const hash = Buffer.from(bump.hash()).toString("hex");
    const record = transactionRecord(
      {
        status: "SUCCESS",
        txHash: hash,
        ledger: 10,
        applicationOrder: 2,
        createdAt: "1796164666",
        envelopeXdr: bump.toEnvelope().toXDR("base64"),
        resultXdr: "AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=",
      },
      "https://port.example.com",
      Networks.TESTNET,
    );
    expect(record).toMatchObject({
      source_account: kp.publicKey(),
      account_muxed: muxed.accountId(),
      account_muxed_id: "42",
      source_account_sequence: "6",
      fee_account: kp.publicKey(),
      max_fee: "400",
      memo_type: "text",
      memo: "hé",
      memo_bytes: Buffer.from("hé").toString("base64"),
      preconditions: {
        timebounds: { min_time: "0" },
        ledgerbounds: { min_ledger: 5 },
        min_account_sequence: "7",
        min_account_sequence_age: "9",
        min_account_sequence_ledger_gap: 3,
        extra_signers: [kp.publicKey()],
      },
      fee_bump_transaction: { hash },
      inner_transaction: { hash: Buffer.from(inner.hash()).toString("hex"), max_fee: "100" },
    });
    expect(record.signatures).toEqual((record.fee_bump_transaction as { signatures: string[] }).signatures);
  });

  it("lists the inner hash as unavailable without a network passphrase", () => {
    const kp = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8));
    const inner = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: kp.publicKey(), asset: Asset.native(), amount: "1" }))
      .setTimeout(0)
      .build();
    const bump = TransactionBuilder.buildFeeBumpTransaction(kp, "200", inner, Networks.TESTNET);
    const record = transactionRecord(
      { status: "SUCCESS", txHash: "ab".repeat(32), ledger: 10, applicationOrder: 1, createdAt: 1796164666, envelopeXdr: bump.toEnvelope().toXDR("base64"), resultXdr: "AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=" },
      "https://port.example.com",
    );
    expect(record.port_completeness.unavailable_fields).toEqual(["fee_meta_xdr", "inner_transaction.hash"]);
    expect(record.inner_transaction).not.toHaveProperty("hash");
  });
});

describe("GET /transactions/{hash}", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(server = sdkServer()) {
    const client = new PortClient(sdkRpcBackend(server, { retries: 0 }), { networkPassphrase: Networks.TESTNET });
    const http = createPortServer(client, { publicBaseUrl: HORIZON });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    close = () => new Promise((resolve) => http.close(() => resolve()));
    return "http://127.0.0.1:" + (http.address() as AddressInfo).port;
  }

  it("answers the Horizon record, links included", async () => {
    const url = await serve();
    const hash = "669098b5798a0c9713ce69813fff67b4a0ec0e34489bc3ac2381d16a20bbd411";
    const res = await fetch(url + "/transactions/" + hash);
    expect(res.status).toBe(200);
    expect(actual((await res.json()) as any)).toEqual(expected(load("horizon/transaction_anchor").body));
  });

  it("answers 404 with the searched RPC window for an unknown hash (fixture getTransaction_not_found)", async () => {
    const url = await serve(sdkServer({ getTransaction: () => answer("getTransaction_not_found") }));
    const res = await fetch(url + "/transactions/" + "0".repeat(64));
    expect(res.status).toBe(404);
    const body = ((await res.json()) as any);
    const horizon = load("horizon/error_tx_not_found").body;
    expect({ ...body, extras: undefined }).toEqual({ ...horizon, extras: undefined });
    expect(body.extras).toMatchObject({ oldest_ledger: "5907249", latest_ledger: "6028208" });
  });

  it("answers 404 for a malformed hash without calling RPC", async () => {
    let calls = 0;
    const url = await serve(sdkServer({ getTransaction: async () => (calls++, answer("getTransaction_anchor")) }));
    expect((await fetch(url + "/transactions/xyz")).status).toBe(404);
    expect(calls).toBe(0);
  });

  it("answers 503 when RPC returns XDR it cannot decode", async () => {
    const url = await serve(
      sdkServer({ getTransaction: async () => ({ ...((await answer("getTransaction_anchor")) as object), resultXdr: "%%" }) }),
    );
    const res = await fetch(url + "/transactions/" + "ab".repeat(32));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).extras).toEqual({ upstream_method: "getTransaction", reason: "malformed" });
  });
});

describe("GET /transactions", () => {
  const LISTED = load("rpc/getTransactions_anchor").body.result.transactions as Array<RpcTransaction & { ledger: number; applicationOrder: number; txHash: string }>;
  const toid = (t: { ledger: number; applicationOrder: number }) => (BigInt(t.ledger) << 32n) | (BigInt(t.applicationOrder) << 12n);
  const LEDGER = 6028204;

  /** getTransactions over the 20 captured transactions of ledger 6028204: exclusive TOID cursor or startLedger. */
  function listBackend(calls: unknown[] = []): RpcBackend {
    return {
      getHealth: async () => ({ oldestLedger: LEDGER, latestLedger: LEDGER }),
      getTransactions: async (request: { startLedger?: number; cursor?: string; limit: number }) => {
        calls.push(request);
        const after = request.cursor !== undefined ? BigInt(request.cursor) : (BigInt(request.startLedger!) << 32n) - 1n;
        const transactions = LISTED.filter((t) => toid(t) > after).slice(0, request.limit);
        return { transactions, cursor: transactions.length > 0 ? (toid(transactions.at(-1)!) + 1n).toString() : (request.cursor ?? "") };
      },
    } as unknown as RpcBackend;
  }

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
  const get = async (url: string) => {
    const res = await fetch(url);
    return { status: res.status, body: ((await res.json()) as any) };
  };

  it("reproduces the records and paging cursors of horizon/transactions_in_ledger", async () => {
    const url = await serve(listBackend());
    const { status, body } = await get(url + "/transactions?limit=10");
    expect(status).toBe(200);
    const horizon = load("horizon/transactions_in_ledger").body;
    const records = body._embedded.records.map(actual);
    expect(JSON.stringify(records)).toBe(JSON.stringify(horizon._embedded.records.map(expected)));
    const cursorOf = (href: string) => new URL(href).searchParams.get("cursor");
    expect(cursorOf(body._links.next.href)).toBe(cursorOf(horizon._links.next.href));
    expect(cursorOf(body._links.prev.href)).toBe(cursorOf(horizon._links.prev.href));
    expect(body._links.next.href).toBe(`${HORIZON}/transactions?cursor=25890939033665536&limit=10&order=asc`);
  });

  it("includes failed transactions only with include_failed=true", async () => {
    const url = await serve(listBackend());
    const failedToo = await get(url + "/transactions?limit=3&include_failed=true");
    expect(failedToo.body._embedded.records.map((r: { successful: boolean }) => r.successful)).toEqual([true, false, true]);
    const successfulOnly = await get(url + "/transactions?limit=3");
    expect(successfulOnly.body._embedded.records.every((r: { successful: boolean }) => r.successful)).toBe(true);
  });

  it("pages descending from the latest ledger and follows next without gaps or repeats", async () => {
    const url = await serve(listBackend());
    const seen: string[] = [];
    let next = url + "/transactions?order=desc&limit=7&include_failed=true";
    for (let i = 0; i < 3; i++) {
      const { status, body } = await get(next);
      expect(status).toBe(200);
      seen.push(...body._embedded.records.map((r: { paging_token: string }) => r.paging_token));
      // Page links carry cursor/limit/order only (Horizon's layout); the filter is re-added.
      next = body._links.next.href.replace(HORIZON, url) + "&include_failed=true";
    }
    expect(seen.map((s) => Number(BigInt(s) >> 12n & 0xfffffn))).toEqual(LISTED.map((t) => t.applicationOrder).reverse());
    // Nothing older than the first transaction inside the window: explicit 410, not an empty page.
    const beyond = await get(next);
    expect(beyond.status).toBe(410);
  });

  it("answers 410 for a cursor below the RPC window", async () => {
    const url = await serve(listBackend());
    const res = await get(url + "/transactions?cursor=" + ((BigInt(LEDGER - 1) << 32n).toString()));
    expect(res.status).toBe(410);
    expect(res.body.type).toBe("https://stellar.org/horizon-errors/before_history");
  });

  it("ends an ascending page early at the call budget with next at the scan position", async () => {
    const { fetchTransactionPage } = await import("../src/transactions.js");
    const { parsePageQuery } = await import("../src/query.js");
    // The 20 captured transactions copied into 15 ledgers: 300 transactions, more than one call.
    const many = Array.from({ length: 15 }, (_, i) => LISTED.map((t) => ({ ...t, ledger: LEDGER + i }))).flat();
    const calls: unknown[] = [];
    const backend = {
      getHealth: async () => ({ oldestLedger: LEDGER, latestLedger: LEDGER + 14 }),
      getTransactions: async (request: { startLedger?: number; cursor?: string; limit: number }) => {
        calls.push(request);
        const after = request.cursor !== undefined ? BigInt(request.cursor) : (BigInt(request.startLedger!) << 32n) - 1n;
        const transactions = many.filter((t) => toid(t) > after).slice(0, request.limit);
        return { transactions, cursor: (toid(transactions.at(-1)!) + 1n).toString() };
      },
    } as unknown as RpcBackend;
    const query = parsePageQuery(new URLSearchParams("limit=200"));
    const page = await fetchTransactionPage(backend, query, HORIZON, { maxCalls: 1 });
    expect(calls).toHaveLength(1);
    expect(page.records).toHaveLength(180); // 200 scanned, 2 failed per 20
    const scanned = toid(many[199]!).toString();
    expect(page.cursors.next).toBe(scanned);
    const rest = await fetchTransactionPage(backend, parsePageQuery(new URLSearchParams("limit=200&cursor=" + scanned)), HORIZON);
    expect(page.records.length + rest.records.length).toBe(270);
    expect(rest.records[0]!.paging_token).toBe(toid(many[200]!).toString());
  });

  it("rejects unparseable include_failed, join, and streaming", async () => {
    const url = await serve(listBackend());
    expect((await get(url + "/transactions?include_failed=yes")).status).toBe(400);
    expect((await get(url + "/transactions?join=transactions")).status).toBe(400);
    expect((await fetch(url + "/transactions", { headers: { accept: "text/event-stream" } })).status).toBe(501);
  });
});
