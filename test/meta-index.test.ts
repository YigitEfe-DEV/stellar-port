import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Asset, Keypair, xdr } from "@stellar/stellar-sdk";
import { extractKeyChanges, ledgerMetaIndex, MemoryKeyStore } from "../src/accounts/meta-index.js";
import { dataEntry, offerEntry, trustlineEntry } from "./support/ledger.js";

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const ID = kp(1);
const ISSUER = kp(2);

const entry = (data: xdr.LedgerEntryData) => new xdr.LedgerEntry({ lastModifiedLedgerSeq: 1, data, ext: xdr.LedgerEntryExt.v0() });
const created = (data: xdr.LedgerEntryData) => xdr.LedgerEntryChange.ledgerEntryCreated(entry(data));
const state = (data: xdr.LedgerEntryData) => xdr.LedgerEntryChange.ledgerEntryState(entry(data));
const removed = (key: xdr.LedgerKey) => xdr.LedgerEntryChange.ledgerEntryRemoved(key);

/** A stand-in for LedgerCloseMeta: extractKeyChanges walks any tree under txProcessing. */
const meta = (...changes: xdr.LedgerEntryChange[]) =>
  ({ type: "v2", v2: { txProcessing: [{ txApplyProcessing: { operations: [{ changes }] } }], txSet: { ignored: true } } }) as unknown as xdr.LedgerCloseMeta;

describe("extractKeyChanges", () => {
  it("turns trustline, pool, data and offer entry changes into key changes", () => {
    const usdc = new Asset("USDC", ISSUER);
    const changes = extractKeyChanges(
      meta(
        created(trustlineEntry(ID, usdc)),
        state(trustlineEntry(ID, "ab".repeat(32))),
        created(dataEntry(ID, "config", Buffer.from("1"))),
        created(offerEntry(ID, 77n)),
        removed(xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: Keypair.fromPublicKey(ID).xdrPublicKey(), offerId: 77n }))),
        removed(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(kp(5)).xdrPublicKey() }))),
      ),
    );
    expect(changes).toEqual([
      { op: "add", account: ID, kind: "trustline", key: "USDC:" + ISSUER },
      { op: "add", account: ID, kind: "liquidityPool", key: "ab".repeat(32) },
      { op: "add", account: ID, kind: "data", key: "config" },
      { op: "add", account: ID, kind: "offer", key: "77" },
      { op: "remove", account: ID, kind: "offer", key: "77" },
      { op: "remove_account", account: kp(5) },
    ]);
  });

  it("decodes a real testnet ledger (fixture 6028204)", () => {
    const raw = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures/testnet/2026-12-01/rpc/getLedgers_anchor.json"), "utf8"),
    ).body.result.ledgers[0];
    const changes = extractKeyChanges(xdr.LedgerCloseMeta.fromXDR(raw.metadataXdr, "base64"));
    const count = (kind: string, op = "add") => changes.filter((c) => c.kind === kind && c.op === op).length;
    // Counted with an independent walk over the same metadata: 176 trustline
    // state/updated changes, 42 offer state/created/updated, 20 offer removals.
    expect(count("trustline")).toBe(176);
    expect(count("offer")).toBe(42);
    expect(count("offer", "remove")).toBe(20);
    for (const c of changes.filter((c) => c.kind === "trustline")) {
      expect(c.key).toMatch(/^[A-Za-z0-9]{1,12}:G[A-Z2-7]{55}$/);
    }
  });
});

describe("MemoryKeyStore", () => {
  it("adds and removes keys, drops merged accounts, tracks coverage", async () => {
    const store = new MemoryKeyStore();
    await store.apply(10, [
      { op: "add", account: ID, kind: "trustline", key: "A:" + ISSUER },
      { op: "add", account: ID, kind: "offer", key: "1" },
      { op: "add", account: kp(3), kind: "data", key: "x" },
    ]);
    await store.apply(11, [{ op: "remove", account: ID, kind: "offer", key: "1" }, { op: "remove_account", account: kp(3) }]);
    expect(await store.keys(ID)).toEqual({ trustlines: ["A:" + ISSUER], liquidityPools: [], dataNames: [], offerIds: [], asOfLedger: 11 });
    expect((await store.keys(kp(3))).dataNames).toEqual([]);
    expect(await store.coverage()).toEqual({ fromLedger: 10, toLedger: 11 });
  });

  it("refuses a gap in the ledger sequence", async () => {
    const store = new MemoryKeyStore();
    await store.apply(10, []);
    await expect(store.apply(12, [])).rejects.toThrow(/does not follow/);
  });
});

describe("ledgerMetaIndex", () => {
  it("ingests ledgers in order from getLedgers and serves keys as a provider", async () => {
    const usdc = new Asset("USDC", ISSUER);
    const metas = [meta(created(trustlineEntry(ID, usdc))), meta(created(dataEntry(ID, "k", Buffer.from("v"))))];
    // Encode through real XDR is not possible for the stand-in, so the backend
    // returns the stand-ins and the decoder is bypassed via a raw marker.
    const ledgers = metas.map((m, i) => ({ sequence: 100 + i, ledgerCloseTime: "0", metadataXdr: "stand-in:" + i, m }));
    const backend = {
      getHealth: async () => ({ latestLedger: 101, oldestLedger: 100 }),
      getLedgers: async ({ startLedger, cursor }: { startLedger?: number; cursor?: string; limit: number }) => {
        const from = cursor ? Number(cursor) + 1 : (startLedger as number);
        const page = ledgers.filter((l) => l.sequence >= from).slice(0, 1);
        return { ledgers: page, cursor: String(page.at(-1)?.sequence ?? from - 1), latestLedger: 101, oldestLedger: 100 };
      },
    };
    const original = xdr.LedgerCloseMeta.fromXDR;
    xdr.LedgerCloseMeta.fromXDR = ((input: string) =>
      input.startsWith("stand-in:") ? metas[Number(input.slice(9))] : original(input, "base64")) as typeof original;
    try {
      const index = ledgerMetaIndex(backend, { batch: 1 });
      expect(await index.ingestNext()).toBe(1);
      expect(await index.ingestNext()).toBe(1);
      expect(await index.ingestNext()).toBe(0);
      expect(await index.keys(ID)).toEqual({
        trustlines: ["USDC:" + ISSUER],
        liquidityPools: [],
        dataNames: ["k"],
        offerIds: [],
        asOfLedger: 101,
        providers: ["ledger-meta-index"],
      });
    } finally {
      xdr.LedgerCloseMeta.fromXDR = original;
    }
  });
});
