import { describe, expect, it } from "vitest";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { EMPTY_KEYS, type AccountKeys } from "../src/accounts/provider.js";
import { accountRecord } from "../src/accounts/record.js";
import { readAccountSnapshot } from "../src/accounts/snapshot.js";
import { accountEntry, dataEntry, EntryBackend, trustlineEntry } from "./support/ledger.js";

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const ID = kp(1);
const ISSUER = kp(2);
const SPONSOR = kp(3);
const COSIGNER = kp(4);

async function record(backend: EntryBackend, keys: Partial<AccountKeys> = {}) {
  const snapshot = await readAccountSnapshot(backend, ID, { ...EMPTY_KEYS, ...keys });
  if (!snapshot) throw new Error("no account");
  return accountRecord(ID, snapshot);
}

describe("accountRecord", () => {
  it("maps a bare account like Horizon: master signer last, no optional fields", async () => {
    const r = await record(new EntryBackend().put(accountEntry(ID, { balance: 0n, thresholds: [1, 0, 0, 0] })));
    expect(r).toEqual({
      id: ID,
      account_id: ID,
      sequence: "123",
      subentry_count: 0,
      last_modified_ledger: 900,
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
      flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false },
      balances: [{ balance: "0.0000000", buying_liabilities: "0.0000000", selling_liabilities: "0.0000000", asset_type: "native" }],
      signers: [{ weight: 1, key: ID, type: "ed25519_public_key" }],
      data: {},
      num_sponsoring: 0,
      num_sponsored: 0,
      paging_token: ID,
    });
  });

  it("orders trustlines by code case-insensitively, native last", async () => {
    const codes = ["USDC", "mZAR", "BTC", "LTC", "mZMW", "ETH"];
    const backend = new EntryBackend().put(accountEntry(ID, { numSubEntries: codes.length }));
    for (const code of codes) backend.put(trustlineEntry(ID, new Asset(code, ISSUER)));
    const r = await record(backend, { trustlines: codes.map((c) => c + ":" + ISSUER) });
    expect(r.balances.map((b) => b.asset_code ?? b.asset_type)).toEqual(["BTC", "ETH", "LTC", "mZAR", "mZMW", "USDC", "native"]);
  });

  it("maps trustline flags, liabilities and sponsor; omits is_clawback_enabled when unset", async () => {
    const backend = new EntryBackend().put(
      accountEntry(ID, { numSubEntries: 2 }),
      { val: trustlineEntry(ID, new Asset("AAA", ISSUER), { balance: 12_345n, flags: 1 | 4, liabilities: [7n, 8n] }), sponsor: SPONSOR, lastModified: 777 },
      trustlineEntry(ID, new Asset("BBB", ISSUER), { flags: 2 }),
    );
    const r = await record(backend, { trustlines: ["AAA:" + ISSUER, "BBB:" + ISSUER] });
    expect(r.balances[0]).toEqual({
      balance: "0.0012345",
      limit: "922337203685.4775807",
      buying_liabilities: "0.0000007",
      selling_liabilities: "0.0000008",
      last_modified_ledger: 777,
      is_authorized: true,
      is_authorized_to_maintain_liabilities: true,
      is_clawback_enabled: true,
      asset_type: "credit_alphanum4",
      asset_code: "AAA",
      asset_issuer: ISSUER,
      sponsor: SPONSOR,
    });
    expect(r.balances[1]).toMatchObject({ is_authorized: false, is_authorized_to_maintain_liabilities: true });
    expect(r.balances[1]).not.toHaveProperty("is_clawback_enabled");
  });

  it("maps pool-share trustlines", async () => {
    const pool = "cd".repeat(32);
    const r = await record(new EntryBackend().put(accountEntry(ID, { numSubEntries: 2 }), trustlineEntry(ID, pool, { balance: 10n })), {
      liquidityPools: [pool],
    });
    expect(r.balances[0]).toEqual({
      balance: "0.0000010",
      limit: "922337203685.4775807",
      last_modified_ledger: 900,
      is_authorized: true,
      is_authorized_to_maintain_liabilities: true,
      asset_type: "liquidity_pool_shares",
      liquidity_pool_id: pool,
    });
  });

  it("maps signers with sponsors, thresholds, sponsorship counters and sequence ledger/time", async () => {
    const backend = new EntryBackend().put({
      val: accountEntry(ID, {
        numSubEntries: 1,
        thresholds: [0, 10, 10, 10],
        signers: [{ key: COSIGNER, weight: 10 }],
        sponsorship: { numSponsored: 4, numSponsoring: 2, signerSponsors: [SPONSOR] },
        seqLedger: 6028972,
        seqTime: 1796168506n,
        liabilities: [5n, 6n],
      }),
      sponsor: SPONSOR,
    });
    const r = await record(backend);
    expect(r.signers).toEqual([
      { weight: 10, key: COSIGNER, type: "ed25519_public_key", sponsor: SPONSOR },
      { weight: 0, key: ID, type: "ed25519_public_key" },
    ]);
    expect(r.thresholds).toEqual({ low_threshold: 10, med_threshold: 10, high_threshold: 10 });
    expect(r).toMatchObject({ num_sponsored: 4, num_sponsoring: 2, sponsor: SPONSOR, sequence_ledger: 6028972, sequence_time: "1796168506" });
    expect(r.balances.at(-1)).toMatchObject({ buying_liabilities: "0.0000005", selling_liabilities: "0.0000006" });
  });

  it("encodes data values as base64 and home domain when set", async () => {
    const backend = new EntryBackend().put(
      accountEntry(ID, { numSubEntries: 2, homeDomain: "example.com" }),
      dataEntry(ID, "passkey", Buffer.from("it's a secret")),
      dataEntry(ID, "empty", Buffer.alloc(0)),
    );
    const r = await record(backend, { dataNames: ["passkey", "empty"] });
    expect(r.data).toEqual({ empty: "", passkey: "aXQncyBhIHNlY3JldA==" });
    expect(r.home_domain).toBe("example.com");
  });
});
