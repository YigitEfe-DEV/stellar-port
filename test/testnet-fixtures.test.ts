import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Contract, Networks, xdr } from "@stellar/stellar-sdk";
import { symbolOf } from "../src/horizon.js";
import { parseTransaction, resolvePayments } from "../src/payments.js";
import type { RpcEvent, RpcTransaction } from "../src/rpc.js";
import { completenessOf } from "../src/accounts/completeness.js";
import { EMPTY_KEYS } from "../src/accounts/provider.js";
import { accountRecord } from "../src/accounts/record.js";
import { readAccountSnapshot } from "../src/accounts/snapshot.js";

/**
 * Paired Horizon / RPC responses captured from the public testnet on
 * 2026-12-01 by scripts/capture-fixtures.mjs. They pin the real CAP-67 event
 * shape and the Horizon record Port has to reproduce for the same operation.
 *
 * The tests name the defects of docs/inventory.md they guard against.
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

/** getTransaction answered from the fixture, as the raw JSON-RPC result. */
const anchorTransaction: RpcTransaction = load("rpc/getTransaction_anchor.json").body.result;
const backend = {
  getTransaction: async (hash: string): Promise<RpcTransaction> => {
    if (hash === manifest.anchor.transactionHash) return anchorTransaction;
    const page = load("rpc/getTransactions_anchor.json").body.result.transactions as Array<RpcTransaction & { txHash: string }>;
    return page.find((t) => t.txHash === hash) ?? { status: "NOT_FOUND" };
  },
};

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

  it("never turn a fee event into a payment", async () => {
    expect(fee).toBeDefined();
    const { payments, skipped } = await resolvePayments(backend, [fee!], { networkPassphrase: Networks.TESTNET });
    expect(payments).toEqual([]);
    expect(skipped.fee).toBe(1);
  });

  // D1 + D3 + D5 + D6 + D8: every field Horizon returns, from RPC data only.
  it("reproduce the Horizon payment record from RPC events and the envelope", async () => {
    const { payments, skipped } = await resolvePayments(backend, anchorEvents, {
      networkPassphrase: Networks.TESTNET,
    });
    expect(skipped.fee).toBe(1);
    expect(payments).toHaveLength(1);
    const { _links, ...horizon } = horizonPayment;
    expect(_links).toBeDefined();
    expect(payments[0]).toEqual(horizon);
  });

  // D1/D2/D7: parity with Horizon for the whole anchor ledger. Horizon's
  // default (include_failed=false) lists only successful payments; a failed
  // transaction emits a fee event and no transfer, so it never shows up here.
  it("match the successful Horizon payments of the anchor ledger", async () => {
    const all = rawEvents.map(parse);
    const { payments } = await resolvePayments(backend, all, { networkPassphrase: Networks.TESTNET });
    const horizon = load("horizon/payments_in_ledger.json")
      .body._embedded.records.filter(
        (r: { type: string; transaction_successful: boolean }) => r.type === "payment" && r.transaction_successful,
      )
      .map(({ _links, ...record }: { _links: unknown }) => record);
    expect(payments).toEqual(horizon);
  });

  // Week 04: the same parity when lookups go through a getTransactions sweep,
  // served from the raw RPC response of the anchor ledger.
  it("match Horizon when transactions come from a getTransactions sweep", async () => {
    type Tx = RpcTransaction & { txHash: string; ledger: number; applicationOrder: number };
    const page = load("rpc/getTransactions_anchor.json").body.result.transactions as Tx[];
    const calls = { single: 0, sweep: 0 };
    const batching = {
      getTransaction: async (hash: string) => {
        calls.single++;
        return backend.getTransaction(hash);
      },
      getTransactions: async ({ cursor, limit }: { cursor?: string; limit: number }) => {
        calls.sweep++;
        const after = BigInt(cursor ?? "0");
        const txs = page
          .filter((t) => ((BigInt(t.ledger) << 32n) | (BigInt(t.applicationOrder) << 12n)) > after)
          .slice(0, limit);
        return { transactions: txs, cursor: "" };
      },
    };
    const all = rawEvents.map(parse);
    const unbatched = await resolvePayments(backend, all, { networkPassphrase: Networks.TESTNET, batch: false });
    const batched = await resolvePayments(batching, all, { networkPassphrase: Networks.TESTNET });
    expect(batched.payments).toEqual(unbatched.payments);
    expect(batched.payments.length).toBeGreaterThan(0);
    // The anchor ledger has a single account-to-account transfer, so the
    // planner keeps one getTransaction instead of a ~30 KB/tx sweep.
    expect(calls).toEqual({ single: 1, sweep: 0 });
    // Every transaction of a real sweep response parses, failed ones included.
    for (const tx of page) {
      expect(parseTransaction(tx, Networks.TESTNET)).toBeDefined();
    }
  });

  // D4: the native balance in Horizon units, from a real account entry.
  it("format the native balance of a real account entry", async () => {
    const result = load("rpc/getLedgerEntries_account_from.json").body.result;
    const raw = result.entries[0];
    const entries = {
      getLedgerEntries: async () => ({
        latestLedger: result.latestLedger as number,
        entries: [
          {
            key: xdr.LedgerKey.fromXDR(raw.key, "base64"),
            val: xdr.LedgerEntryData.fromXDR(raw.xdr, "base64"),
            lastModifiedLedgerSeq: raw.lastModifiedLedgerSeq as number,
          },
        ],
      }),
    };
    const snapshot = await readAccountSnapshot(entries, manifest.anchor.from, EMPTY_KEYS);
    if (!snapshot) throw new Error("fixture account not found");
    const horizon = { ...accountRecord(manifest.anchor.from, snapshot), port_completeness: completenessOf(snapshot, { providers: [] }) };
    expect(horizon.balances).toEqual([
      {
        balance: "12631.5638351",
        buying_liabilities: "0.0000000",
        selling_liabilities: "0.0000000",
        asset_type: "native",
      },
    ]);
    expect(horizon.last_modified_ledger).toBe(6028209);
    // No subentries, so the balance list is provably complete.
    expect(horizon.port_completeness).toMatchObject({ balances: "complete", as_of_ledger: 6028209 });
    // Same fields as the Horizon record captured a few ledgers earlier.
    const { _links, balances: _b, last_modified_ledger: _l, last_modified_time: _t, sequence: _s, sequence_ledger: _sl, sequence_time: _st, ...stable } =
      load("horizon/account_from.json").body;
    const { balances: _b2, last_modified_ledger: _l2, sequence: _s2, sequence_ledger: _sl2, sequence_time: _st2, port_completeness: _p, ...ours } = horizon;
    expect(_links).toBeDefined();
    expect(ours).toEqual(stable);
  });
});
