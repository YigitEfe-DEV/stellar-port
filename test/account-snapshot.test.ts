import { describe, expect, it } from "vitest";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { EMPTY_KEYS } from "../src/accounts/provider.js";
import { readAccountSnapshot } from "../src/accounts/snapshot.js";
import { accountEntry, dataEntry, EntryBackend, offerEntry, trustlineEntry } from "./support/ledger.js";

const ID = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const ISSUER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const SPONSOR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const USDC = new Asset("USDC", ISSUER);
const POOL = "ab".repeat(32);

describe("readAccountSnapshot", () => {
  it("returns null for a missing account", async () => {
    expect(await readAccountSnapshot(new EntryBackend(), ID, EMPTY_KEYS)).toBeNull();
  });

  it("reads trustlines, pool shares, data and offers that exist, ignoring listed keys that do not", async () => {
    const backend = new EntryBackend().put(
      accountEntry(ID, { numSubEntries: 6 }),
      { val: trustlineEntry(ID, USDC, { balance: 5n }), sponsor: SPONSOR, lastModified: 950 },
      trustlineEntry(ID, POOL),
      dataEntry(ID, "config", Buffer.from("v1")),
      offerEntry(ID, 42n),
    );
    const snapshot = await readAccountSnapshot(backend, ID, {
      trustlines: ["USDC:" + ISSUER, "EURC:" + ISSUER],
      liquidityPools: [POOL],
      dataNames: ["config", "missing"],
      offerIds: ["42", "43"],
    });
    expect(snapshot?.asOfLedger).toBe(1000);
    expect(snapshot?.trustlines.map((t) => [t.asset, t.sponsor, t.lastModifiedLedger])).toEqual([
      ["USDC:" + ISSUER, SPONSOR, 950],
    ]);
    expect(snapshot?.poolShares.map((p) => p.poolId)).toEqual([POOL]);
    expect(snapshot?.data.map((d) => d.name)).toEqual(["config"]);
    expect(snapshot?.offers).toBe(1);
    expect(backend.calls).toBe(1);
  });

  it("splits more than 200 keys over several calls of the same ledger", async () => {
    const backend = new EntryBackend().put(accountEntry(ID, { numSubEntries: 450 }));
    const offerIds = Array.from({ length: 450 }, (_, i) => String(i + 1));
    for (const id of offerIds) backend.put(offerEntry(ID, BigInt(id)));
    const snapshot = await readAccountSnapshot(backend, ID, { ...EMPTY_KEYS, offerIds });
    expect(snapshot?.offers).toBe(450);
    expect(backend.calls).toBe(3);
  });

  it("retries when the calls report different ledgers, then refuses to mix them", async () => {
    const backend = new EntryBackend().put(accountEntry(ID));
    const offerIds = Array.from({ length: 300 }, (_, i) => String(i + 1));
    backend.ledgers = [1000, 1001, 1001, 1001];
    const snapshot = await readAccountSnapshot(backend, ID, { ...EMPTY_KEYS, offerIds });
    expect(snapshot?.asOfLedger).toBe(1001);

    const drifting = new EntryBackend().put(accountEntry(ID));
    drifting.ledgers = [1, 2, 3, 4, 5, 6, 7];
    await expect(readAccountSnapshot(drifting, ID, { ...EMPTY_KEYS, offerIds })).rejects.toMatchObject({ status: 503 });
  });

  it("skips malformed keys instead of sending them to RPC", async () => {
    const backend = new EntryBackend().put(accountEntry(ID));
    const snapshot = await readAccountSnapshot(backend, ID, {
      trustlines: ["native", "nope"],
      liquidityPools: ["xyz"],
      dataNames: ["x".repeat(65)],
      offerIds: ["-1", "abc"],
    });
    expect(snapshot).not.toBeNull();
  });
});
