import { describe, expect, it } from "vitest";
import { Asset, Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import type { LedgerEntryResult, RpcBackend } from "../src/rpc.js";
import { PortError } from "../src/errors.js";
import { PortClient } from "../src/server.js";

const ACCOUNT = Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const ISSUER = Keypair.fromRawEd25519Seed(Uint8Array.from({ length: 32 }, (_, i) => i + 50)).publicKey();
const USDC = new Asset("USDC", ISSUER);
const EURC = new Asset("EURC", ISSUER);

function accountEntry(numSubEntries: number, balance = 25_000_000n): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: ACCOUNT.xdrPublicKey(),
      balance,
      seqNum: 123n,
      numSubEntries,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    }),
  );
}

function trustlineEntry(asset: Asset, balance: bigint, liabilities?: [bigint, bigint]): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.trustline(
    new xdr.TrustLineEntry({
      accountId: ACCOUNT.xdrPublicKey(),
      asset: asset.toTrustLineXDRObject(),
      balance,
      limit: 9_223_372_036_854_775_807n,
      flags: 1,
      ext: liabilities
        ? xdr.TrustLineEntryExt.v1(
            new xdr.TrustLineEntryV1({
              liabilities: new xdr.Liabilities({ buying: liabilities[0], selling: liabilities[1] }),
              ext: xdr.TrustLineEntryV1Ext.v0(),
            }),
          )
        : xdr.TrustLineEntryExt.v0(),
    }),
  );
}

/** A backend that answers getLedgerEntries from a fixed set of entries. */
function backend(entries: xdr.LedgerEntryData[], calls: unknown[] = []): RpcBackend {
  const keyOf = (data: xdr.LedgerEntryData): string => {
    if (data.type === "account") {
      return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.account.accountId })).toXDR("base64");
    }
    if (data.type === "trustline") {
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({ accountId: data.trustLine.accountId, asset: data.trustLine.asset }),
      ).toXDR("base64");
    }
    throw new Error("unsupported entry in test backend");
  };
  const stored = new Map(entries.map((e) => [keyOf(e), e]));
  return {
    getLedgerEntries: async (...keys) => {
      calls.push({ method: "getLedgerEntries", keys: keys.length });
      const found: LedgerEntryResult[] = [];
      for (const key of keys) {
        const val = stored.get(key.toXDR("base64"));
        if (val) found.push({ key, val, lastModifiedLedgerSeq: 900 });
      }
      return { entries: found, latestLedger: 1000 };
    },
    getAccountEntry: async () => null,
    getHealth: async () => ({ latestLedger: 1000, oldestLedger: 1 }),
    getNetwork: async () => ({ passphrase: Networks.TESTNET, protocolVersion: 30 }),
    getEvents: async (request) => {
      calls.push({ method: "getEvents", request });
      return { events: [], cursor: "", latestLedger: 1000, oldestLedger: 1 };
    },
    getTransaction: async () => ({ status: "NOT_FOUND" }),
  };
}

describe("accounts().accountId", () => {
  it("formats the native balance in Horizon units (D4)", async () => {
    const client = new PortClient(backend([accountEntry(0)]));
    const account = await client.accounts().accountId(ACCOUNT.publicKey());
    expect(account.balances).toEqual([
      { balance: "2.5000000", buying_liabilities: "0.0000000", selling_liabilities: "0.0000000", asset_type: "native" },
    ]);
    expect(account.last_modified_ledger).toBe(900);
    expect(account.port_completeness).toEqual({
      balances: "complete",
      data: "complete",
      as_of_ledger: 1000,
      subentries: { total: 0, accounted: 0 },
      providers: [],
      // The mock backend has no getLedgers, so the close time is unknown.
      unavailable_fields: ["last_modified_time"],
    });
  });

  it("lists configured trustlines before native and reads them in one request (D9)", async () => {
    const calls: unknown[] = [];
    const client = new PortClient(backend([accountEntry(1), trustlineEntry(USDC, 123_4567890n)], calls), {
      trustlineAssets: ["USDC:" + ISSUER, "EURC:" + ISSUER],
    });
    const account = await client.accounts().accountId(ACCOUNT.publicKey());
    expect(calls).toEqual([{ method: "getLedgerEntries", keys: 3 }]);
    expect(account.balances).toHaveLength(2);
    expect(account.balances[0]).toMatchObject({
      balance: "123.4567890",
      limit: "922337203685.4775807",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER,
      is_authorized: true,
      // Authorized implies authorized to maintain liabilities (week 05 fix).
      is_authorized_to_maintain_liabilities: true,
    });
    expect(account.balances[0]).not.toHaveProperty("is_clawback_enabled");
    expect(account.balances[1]?.asset_type).toBe("native");
    expect(account.port_completeness.balances).toBe("complete");
  });

  it("reads trustline liabilities from the v1 extension", async () => {
    const client = new PortClient(backend([accountEntry(1), trustlineEntry(USDC, 10n, [30_000_000n, 5n])]), {
      trustlineAssets: ["USDC:" + ISSUER],
    });
    const account = await client.accounts().accountId(ACCOUNT.publicKey());
    expect(account.balances[0]).toMatchObject({ buying_liabilities: "3.0000000", selling_liabilities: "0.0000005" });
  });

  it("marks the balance list incomplete when subentries are unexplained (D9)", async () => {
    const client = new PortClient(backend([accountEntry(2), trustlineEntry(EURC, 1n)]), {
      trustlineAssets: ["USDC:" + ISSUER],
    });
    const account = await client.accounts().accountId(ACCOUNT.publicKey());
    expect(account.balances.map((b) => b.asset_type)).toEqual(["native"]);
    expect(account.port_completeness.balances).toBe("incomplete");
  });

  it("refuses an incomplete account in error mode", async () => {
    const client = new PortClient(backend([accountEntry(1)]), { incompleteAccounts: "error" });
    await expect(client.accounts().accountId(ACCOUNT.publicKey())).rejects.toMatchObject({ status: 501 });
  });

  it("answers 404 for a missing account and 400 for a malformed id", async () => {
    const client = new PortClient(backend([]));
    await expect(client.accounts().accountId(ACCOUNT.publicKey())).rejects.toMatchObject({ status: 404 });
    await expect(client.accounts().accountId("GNOTANACCOUNT")).rejects.toBeInstanceOf(PortError);
    await expect(client.accounts().accountId("GNOTANACCOUNT")).rejects.toMatchObject({ status: 400 });
  });

  it("rejects a misconfigured trustline asset", async () => {
    // A configuration error, raised when the client is built.
    expect(() => new PortClient(backend([accountEntry(0)]), { trustlineAssets: ["native"] })).toThrow(/trustlineAssets/);
  });
});

describe("payments().page", () => {
  const query = { cursor: "", limit: 10, order: "asc" as const };
  // W06: Horizon /payments also lists operations whose only asset event is a
  // CAP-67 mint/burn/clawback (horizon/payments_ledger_6052999, 2026-12-03:
  // a payment sent by its issuer emits `mint`).
  it("asks RPC for CAP-67 asset contract events, not system events (D2, W06)", async () => {
    const calls: Array<{ method: string; request?: { filters: Array<{ type?: string; topics?: string[][] }> } }> = [];
    const client = new PortClient(backend([], calls));
    await client.payments().page(query);
    const request = calls.find((c) => c.method === "getEvents")?.request;
    const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
    expect(request?.filters).toEqual([
      { type: "contract", topics: [[sym("transfer"), "**"], [sym("mint"), "**"], [sym("burn"), "**"], [sym("clawback"), "**"]] },
    ]);
  });

  it("filters on the account in RPC, as sender, recipient, minted-to, burned- or clawed-back-from (D2, W06)", async () => {
    const calls: Array<{ method: string; request?: { filters: Array<{ topics?: string[][] }> } }> = [];
    const client = new PortClient(backend([], calls));
    await client.payments().page(query, ACCOUNT.publicKey());
    const filters = calls.find((c) => c.method === "getEvents")?.request?.filters ?? [];
    expect(filters).toHaveLength(1);
    const topics = filters[0]?.topics ?? [];
    const address = topics[0]?.[1];
    const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
    expect(topics).toEqual([
      [sym("transfer"), address, "*", "*"],
      [sym("transfer"), "*", address, "*"],
      [sym("mint"), address, "*"],
      [sym("burn"), address, "*"],
      [sym("clawback"), address, "*"],
    ]);
  });
});
