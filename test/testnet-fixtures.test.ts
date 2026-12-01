import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Contract, xdr } from "@stellar/stellar-sdk";
import { paymentFromEvent, symbolOf } from "../src/horizon.js";
import type { RpcEvent } from "../src/rpc.js";

/**
 * Paired Horizon / RPC responses captured from the public testnet on
 * 2026-12-01 by scripts/capture-fixtures.mjs. They pin the real CAP-67 event
 * shape and the Horizon record Port has to reproduce for the same operation.
 *
 * `it.fails` marks a known defect from docs/inventory.md: the test asserts the
 * correct Horizon output and currently fails. When a defect is fixed the test
 * starts passing, `it.fails` reports that, and the marker must be removed.
 */

const DIR = join(import.meta.dirname, "fixtures", "testnet", "2026-12-01");
const load = (path: string) => JSON.parse(readFileSync(join(DIR, path), "utf8"));

const manifest = load("manifest.json");
const horizonPayment = load("horizon/payment_anchor_page.json").body._embedded.records[0];
const rawEvents: Array<Record<string, unknown>> = load("rpc/getEvents_anchor_ledger.json").body.result.events;

/** Parse a raw JSON-RPC event the way the SDK 17 client does. */
function parse(raw: Record<string, unknown>): RpcEvent {
  return {
    ...(raw as unknown as RpcEvent),
    contractId: raw.contractId ? new Contract(raw.contractId as string) : undefined,
    topic: ((raw.topic as string[]) ?? []).map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(raw.value as string, "base64"),
  };
}

const anchorEvents = rawEvents.filter((e) => e.txHash === manifest.anchor.transactionHash).map(parse);
const transfer = anchorEvents.find((e) => symbolOf(e.topic?.[0]) === "transfer");
const fee = anchorEvents.find((e) => symbolOf(e.topic?.[0]) === "fee");

describe("testnet fixtures 2026-12-01", () => {
  it("pin the CAP-67 wire shape of a native transfer", () => {
    expect(transfer).toBeDefined();
    expect(transfer!.type).toBe("contract");
    expect(transfer!.topic).toHaveLength(4);
    const asset = transfer!.topic![3]!;
    expect(asset.type).toBe("scvString");
    expect(asset.type === "scvString" && asset.value.toString()).toBe("native");
    expect(transfer!.value!.type).toBe("scvI128");
    expect(transfer).toHaveProperty("txHash", manifest.anchor.transactionHash);
    expect(transfer).not.toHaveProperty("transactionHash");
  });

  it("pin the Horizon record for the same operation", () => {
    expect(horizonPayment.transaction_hash).toBe(manifest.anchor.transactionHash);
    expect(horizonPayment.amount).toBe("1.0000000");
    expect(horizonPayment.paging_token).toBe(manifest.anchor.pagingToken);
  });

  it("never turn a fee event into a payment", () => {
    expect(fee).toBeDefined();
    expect(paymentFromEvent(fee!)).toBeUndefined();
  });

  // D1: a bare i128 value is not read, so the real transfer is dropped.
  it.fails("D1: map a real native transfer to a payment", () => {
    expect(paymentFromEvent(transfer!)).toBeDefined();
  });

  // D1 + D3 + D5 + D8: the full record must match Horizon on the shared fields.
  it.fails("D3/D5/D8: reproduce Horizon amount, hash and paging token", () => {
    const payment = paymentFromEvent(transfer!);
    expect(payment).toMatchObject({
      id: horizonPayment.id,
      paging_token: horizonPayment.paging_token,
      type: "payment",
      type_i: 1,
      transaction_hash: horizonPayment.transaction_hash,
      from: horizonPayment.from,
      to: horizonPayment.to,
      amount: horizonPayment.amount,
      asset_type: "native",
      created_at: horizonPayment.created_at,
    });
  });
});
