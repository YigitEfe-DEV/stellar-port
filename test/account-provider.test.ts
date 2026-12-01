import { describe, expect, it } from "vitest";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import {
  checkProviderNetwork,
  combineProviders,
  EMPTY_KEYS,
  staticKeyProvider,
  type AccountDataProvider,
} from "../src/accounts/provider.js";

const ISSUER = Keypair.random().publicKey();
const USDC = "USDC:" + ISSUER;
const EURC = "EURC:" + ISSUER;

const fixed = (name: string, keys: Partial<typeof EMPTY_KEYS>, asOfLedger?: number): AccountDataProvider => ({
  name,
  keys: async () => ({ ...EMPTY_KEYS, ...keys, providers: [name], ...(asOfLedger !== undefined ? { asOfLedger } : {}) }),
});

describe("staticKeyProvider", () => {
  it("returns the configured trustlines, deduplicated", async () => {
    const keys = await staticKeyProvider([USDC, EURC, USDC]).keys("G...");
    expect(keys).toEqual({ ...EMPTY_KEYS, trustlines: [USDC, EURC], providers: ["static"] });
  });

  it("rejects native and malformed assets at configuration time", () => {
    expect(() => staticKeyProvider(["native"])).toThrow(/trustlineAssets/);
    expect(() => staticKeyProvider(["USDC"])).toThrow(/trustlineAssets/);
  });
});

describe("combineProviders", () => {
  it("unions keys and keeps the oldest as-of ledger", async () => {
    const combined = combineProviders([
      fixed("a", { trustlines: [USDC], offerIds: ["1"] }, 120),
      fixed("b", { trustlines: [USDC, EURC], dataNames: ["x"] }, 100),
    ]);
    const keys = await combined.keysWithFailures("G...");
    expect(keys.trustlines.sort()).toEqual([USDC, EURC].sort());
    expect(keys.offerIds).toEqual(["1"]);
    expect(keys.dataNames).toEqual(["x"]);
    expect(keys.asOfLedger).toBe(100);
    expect(keys.providers).toEqual(["a", "b"]);
    expect(keys.failed).toEqual([]);
  });

  it("degrades instead of failing when one provider throws", async () => {
    const broken: AccountDataProvider = { name: "broken", keys: async () => Promise.reject(new Error("down")) };
    const keys = await combineProviders([fixed("a", { trustlines: [USDC] }), broken]).keysWithFailures("G...");
    expect(keys.trustlines).toEqual([USDC]);
    expect(keys.failed).toEqual(["broken"]);
  });
});

describe("checkProviderNetwork", () => {
  it("refuses a provider of another network", () => {
    const provider = { ...fixed("p", {}), networkPassphrase: Networks.PUBLIC };
    expect(() => checkProviderNetwork(provider, Networks.TESTNET)).toThrow(/serves/);
    expect(() => checkProviderNetwork(provider, Networks.PUBLIC)).not.toThrow();
    expect(() => checkProviderNetwork(fixed("q", {}), Networks.TESTNET)).not.toThrow();
  });
});
