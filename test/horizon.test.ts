import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { paymentFromEvent, paymentsFromEvents } from "../src/horizon.js";
import type { RpcEvent } from "../src/rpc.js";

const FROM = Address.account(
  Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).rawPublicKey(),
);
const TO = Address.account(
  Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 100)).rawPublicKey(),
);

function event(overrides: Partial<RpcEvent> = {}): RpcEvent {
  return {
    id: "1-2-3",
    type: "system",
    ledger: 1000,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    transactionIndex: 2,
    operationIndex: 3,
    transactionHash: "abc",
    inSuccessfulContractCall: false,
    cursor: "1000-2-3",
    topic: [
      xdr.ScVal.scvSymbol("payment"),
      FROM.toScVal(),
      TO.toScVal(),
    ],
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(1500n, { type: "i128" }),
      }),
    ]),
    ...overrides,
  };
}

describe("paymentFromEvent", () => {
  it("maps a CAP-67 asset event to a Horizon payment", () => {
    const payment = paymentFromEvent(event());
    expect(payment).toBeDefined();
    expect(payment?.type).toBe("payment");
    expect(payment?.type_i).toBe(1);
    expect(payment?.from).toBe(FROM.toString());
    expect(payment?.to).toBe(TO.toString());
    expect(payment?.amount).toBe("1500");
    expect(payment?.asset_type).toBe("native");
    expect(payment?.transaction_hash).toBe("abc");
    expect(payment?.ledger).toBe(1000);
  });

  it("treats a transfer event as a payment", () => {
    const payment = paymentFromEvent(
      event({ topic: [xdr.ScVal.scvSymbol("transfer"), FROM.toScVal(), TO.toScVal()] }),
    );
    expect(payment?.type).toBe("payment");
  });

  it("ignores an event that does not carry an asset movement", () => {
    expect(paymentFromEvent(event({ topic: [xdr.ScVal.scvSymbol("something")] }))).toBeUndefined();
  });

  it("ignores an event without a topic", () => {
    expect(paymentFromEvent(event({ topic: [] }))).toBeUndefined();
  });

  it("builds a paging token out of the position of the event", () => {
    expect(paymentFromEvent(event())?.paging_token).toBe("1000-2-3");
  });
});

describe("paymentsFromEvents", () => {
  it("keeps the payments and drops the rest", () => {
    const payments = paymentsFromEvents([
      event(),
      event({ topic: [xdr.ScVal.scvSymbol("other")] }),
      event({ transactionIndex: 9 }),
    ]);
    expect(payments).toHaveLength(2);
  });
});
