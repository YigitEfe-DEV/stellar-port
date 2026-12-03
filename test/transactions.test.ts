import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Account, Asset, Keypair, Memo, MuxedAccount, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { sdkRpcBackend, type RpcTransaction } from "../src/rpc.js";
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
    expect(actual(await res.json())).toEqual(expected(load("horizon/transaction_anchor").body));
  });

  it("answers 404 with the searched RPC window for an unknown hash (fixture getTransaction_not_found)", async () => {
    const url = await serve(sdkServer({ getTransaction: () => answer("getTransaction_not_found") }));
    const res = await fetch(url + "/transactions/" + "0".repeat(64));
    expect(res.status).toBe(404);
    const body = await res.json();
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
    expect((await res.json()).extras).toEqual({ upstream_method: "getTransaction", reason: "malformed" });
  });
});
