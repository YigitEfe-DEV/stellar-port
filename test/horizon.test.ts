import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { decodeAssetEvent, paymentFromEvent, type OperationContext } from "../src/horizon.js";
import type { RpcEvent } from "../src/rpc.js";

const FROM = Address.account(
  Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).rawPublicKey(),
).toString();
const TO = Address.account(
  Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 100)).rawPublicKey(),
).toString();
const ISSUER = Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 200)).publicKey();

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const str = (s: string) => xdr.ScVal.scvString(s);
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

/** A CAP-67 event in the shape testnet returns it (see testnet-fixtures.test.ts). */
function event(overrides: Partial<RpcEvent> = {}): RpcEvent {
  return {
    id: "0004294971392-0000000000",
    type: "contract",
    ledger: 1000,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 2,
    operationIndex: 0,
    txHash: "ab".repeat(32),
    topic: [sym("transfer"), addr(FROM), addr(TO), str("native")],
    value: i128(15_000_000n),
    ...overrides,
  };
}

const PAYMENT_OP: OperationContext = {
  type: "payment",
  sourceAccount: FROM,
  destination: TO,
  amount: 15_000_000n,
  transactionSuccessful: true,
};

describe("decodeAssetEvent", () => {
  it("decodes a native transfer with a bare i128 value", () => {
    expect(decodeAssetEvent(event())).toEqual({
      kind: "transfer",
      from: FROM,
      to: TO,
      asset: { asset_type: "native" },
      amount: 15_000_000n,
    });
  });

  it("reads the issued asset from the SEP-11 topic", () => {
    const decoded = decodeAssetEvent(
      event({ topic: [sym("transfer"), addr(FROM), addr(TO), str("USDC:" + ISSUER)] }),
    );
    expect(decoded?.asset).toEqual({ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER });
  });

  it("reads amount and u64 muxed id from a map value", () => {
    const value = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("amount"), val: i128(7n) }),
      new xdr.ScMapEntry({ key: sym("to_muxed_id"), val: nativeToScVal(42n, { type: "u64" }) }),
    ]);
    expect(decodeAssetEvent(event({ value }))).toMatchObject({ amount: 7n, toMuxedId: 42n });
  });

  it("puts the recipient of a mint at topic 1", () => {
    expect(decodeAssetEvent(event({ topic: [sym("mint"), addr(TO), str("native")] }))).toMatchObject({
      kind: "mint",
      to: TO,
    });
  });

  it("decodes a fee event", () => {
    expect(decodeAssetEvent(event({ topic: [sym("fee"), addr(FROM)], value: i128(100n) }))).toEqual({
      kind: "fee",
      from: FROM,
      amount: 100n,
    });
  });

  it("rejects system events, unknown names, malformed assets and wrong arity", () => {
    expect(decodeAssetEvent(event({ type: "system" }))).toBeUndefined();
    expect(decodeAssetEvent(event({ topic: [sym("something"), addr(FROM), addr(TO), str("native")] }))).toBeUndefined();
    expect(decodeAssetEvent(event({ topic: [sym("transfer"), addr(FROM), addr(TO), str("XLM")] }))).toBeUndefined();
    expect(decodeAssetEvent(event({ topic: [sym("transfer"), addr(FROM), addr(TO)] }))).toBeUndefined();
    expect(decodeAssetEvent(event({ topic: [] }))).toBeUndefined();
    expect(decodeAssetEvent(event({ value: str("1") }))).toBeUndefined();
  });
});

describe("paymentFromEvent", () => {
  it("maps a transfer of a payment operation to a Horizon payment", () => {
    expect(paymentFromEvent(event(), PAYMENT_OP)).toEqual({
      id: "4294967304193",
      paging_token: "4294967304193",
      transaction_successful: true,
      source_account: FROM,
      type: "payment",
      type_i: 1,
      created_at: "2026-01-01T00:00:00Z",
      transaction_hash: "ab".repeat(32),
      asset_type: "native",
      from: FROM,
      to: TO,
      amount: "1.5000000",
    });
  });

  it("requires the operation to be a payment", () => {
    expect(paymentFromEvent(event(), undefined)).toBeUndefined();
    expect(paymentFromEvent(event(), { ...PAYMENT_OP, type: "create_account" })).toBeUndefined();
    expect(paymentFromEvent(event(), { ...PAYMENT_OP, type: "invoke_host_function" })).toBeUndefined();
  });

  it("never turns mint, burn, clawback or fee into a payment", () => {
    for (const topic of [
      [sym("mint"), addr(TO), str("native")],
      [sym("burn"), addr(FROM), str("native")],
      [sym("clawback"), addr(FROM), str("native")],
      [sym("fee"), addr(FROM)],
    ]) {
      expect(paymentFromEvent(event({ topic }), PAYMENT_OP)).toBeUndefined();
    }
  });

  it("rejects an event that disagrees with its operation", () => {
    expect(paymentFromEvent(event(), { ...PAYMENT_OP, amount: 1n })).toBeUndefined();
    expect(paymentFromEvent(event(), { ...PAYMENT_OP, destination: FROM })).toBeUndefined();
  });

  it("rejects an event without a transaction hash", () => {
    expect(paymentFromEvent(event({ txHash: undefined }), PAYMENT_OP)).toBeUndefined();
  });

  it("carries the muxed destination of the operation", () => {
    const payment = paymentFromEvent(event(), {
      ...PAYMENT_OP,
      destinationMuxed: "MAAA",
      destinationMuxedId: "42",
    });
    expect(payment).toMatchObject({ to: TO, to_muxed: "MAAA", to_muxed_id: "42" });
  });
});
