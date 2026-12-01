import { describe, expect, it } from "vitest";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { completenessOf } from "../src/accounts/completeness.js";
import { EMPTY_KEYS, type AccountKeys } from "../src/accounts/provider.js";
import { readAccountSnapshot } from "../src/accounts/snapshot.js";
import { accountEntry, dataEntry, EntryBackend, offerEntry, trustlineEntry } from "./support/ledger.js";

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const ID = kp(1);
const ISSUER = kp(2);
const USDC = new Asset("USDC", ISSUER);
const POOL = "ef".repeat(32);

async function check(backend: EntryBackend, keys: Partial<AccountKeys>, context = { providers: ["test"] }) {
  const snapshot = await readAccountSnapshot(backend, ID, { ...EMPTY_KEYS, ...keys });
  return completenessOf(snapshot!, context);
}

describe("completenessOf", () => {
  it("is complete for an account without subentries", async () => {
    expect(await check(new EntryBackend().put(accountEntry(ID)), {})).toEqual({
      balances: "complete",
      data: "complete",
      as_of_ledger: 1000,
      subentries: { total: 0, accounted: 0 },
      providers: ["test"],
    });
  });

  it("counts signers, trustlines, data, offers and pool shares (two each)", async () => {
    const backend = new EntryBackend().put(
      accountEntry(ID, { numSubEntries: 7, signers: [{ key: kp(9), weight: 1 }] }),
      trustlineEntry(ID, USDC),
      trustlineEntry(ID, POOL),
      dataEntry(ID, "a", Buffer.from("1")),
      offerEntry(ID, 5n),
      offerEntry(ID, 6n),
    );
    const c = await check(backend, { trustlines: ["USDC:" + ISSUER], liquidityPools: [POOL], dataNames: ["a"], offerIds: ["5", "6"] });
    expect(c.subentries).toEqual({ total: 7, accounted: 7 });
    expect(c.balances).toBe("complete");
  });

  it("is incomplete when a provider missed a trustline", async () => {
    const backend = new EntryBackend().put(accountEntry(ID, { numSubEntries: 2 }), trustlineEntry(ID, USDC));
    const c = await check(backend, { trustlines: ["USDC:" + ISSUER] });
    expect(c).toMatchObject({ balances: "incomplete", data: "incomplete", subentries: { total: 2, accounted: 1 } });
  });

  it("is incomplete when a stale provider lists a removed trustline and misses the new one", async () => {
    // The provider still lists USDC (removed); the account now holds EURC instead.
    const backend = new EntryBackend().put(accountEntry(ID, { numSubEntries: 1 }), trustlineEntry(ID, new Asset("EURC", ISSUER)));
    const c = await check(backend, { trustlines: ["USDC:" + ISSUER] });
    expect(c.subentries).toEqual({ total: 1, accounted: 0 });
    expect(c.balances).toBe("incomplete");
  });

  it("reports failed providers and unavailable fields", async () => {
    const snapshot = await readAccountSnapshot(new EntryBackend().put(accountEntry(ID)), ID, EMPTY_KEYS);
    expect(
      completenessOf(snapshot!, { providers: ["static"], failedProviders: ["horizon"], unavailableFields: ["last_modified_time"] }),
    ).toMatchObject({ failed_providers: ["horizon"], unavailable_fields: ["last_modified_time"] });
  });
});
