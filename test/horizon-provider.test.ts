import { describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { horizonKeyProvider } from "../src/accounts/horizon-provider.js";

const BASE = "https://horizon.example";
const ID = "GB4MMSZ5FY3KOCMMN77DNJBSKXFZVRXMLM5SKKDIVGTWGR55DKJM7GSD";
const POOL = "ab".repeat(32);

/** A fetch over a map of path → JSON body (404 when absent). */
function fakeFetch(routes: Record<string, unknown>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    seen.push(url);
    const body = routes[url.replace(BASE, "")];
    return new Response(body === undefined ? "{}" : JSON.stringify(body), {
      status: body === undefined ? 404 : 200,
      headers: { "latest-ledger": "6029000" },
    });
  }) as typeof fetch;
}

const root = { network_passphrase: Networks.TESTNET };

describe("horizonKeyProvider", () => {
  it("takes asset, pool, data and offer keys from Horizon and nothing else", async () => {
    const seen: string[] = [];
    const provider = horizonKeyProvider({
      baseUrl: BASE,
      networkPassphrase: Networks.TESTNET,
      fetch: fakeFetch(
        {
          "/": root,
          [`/accounts/${ID}`]: {
            balances: [
              { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GISSUER", balance: "999" },
              { asset_type: "liquidity_pool_shares", liquidity_pool_id: POOL },
              { asset_type: "native", balance: "1" },
            ],
            data: { passkey: "aXQncyBhIHNlY3JldA==" },
          },
          [`/accounts/${ID}/offers?limit=200&order=asc`]: { _embedded: { records: [{ id: "11" }, { id: "12" }] } },
        },
        seen,
      ),
    });
    expect(await provider.keys(ID)).toEqual({
      trustlines: ["USDC:GISSUER"],
      liquidityPools: [POOL],
      dataNames: ["passkey"],
      offerIds: ["11", "12"],
      providers: ["horizon-temporary"],
      asOfLedger: 6029000,
    });
    expect(seen[0]).toBe(BASE + "/");
  });

  it("returns no keys for an account Horizon does not know", async () => {
    const provider = horizonKeyProvider({ baseUrl: BASE, networkPassphrase: Networks.TESTNET, fetch: fakeFetch({ "/": root }) });
    expect((await provider.keys(ID)).trustlines).toEqual([]);
  });

  it("refuses a Horizon of another network", async () => {
    const provider = horizonKeyProvider({
      baseUrl: BASE,
      networkPassphrase: Networks.TESTNET,
      fetch: fakeFetch({ "/": { network_passphrase: Networks.PUBLIC } }),
    });
    await expect(provider.keys(ID)).rejects.toThrow(/serves/);
  });

  it("never follows a next link to another origin", async () => {
    const records = Array.from({ length: 200 }, (_, i) => ({ id: String(i + 1) }));
    const provider = horizonKeyProvider({
      baseUrl: BASE,
      networkPassphrase: Networks.TESTNET,
      fetch: fakeFetch({
        "/": root,
        [`/accounts/${ID}`]: { balances: [], data: {} },
        [`/accounts/${ID}/offers?limit=200&order=asc`]: {
          _embedded: { records },
          _links: { next: { href: "https://evil.example/steal" } },
        },
      }),
    });
    await expect(provider.keys(ID)).rejects.toThrow(/off https:\/\/horizon.example/);
  });

  it("stops listing offers at maxOffers", async () => {
    const page = (from: number) => ({
      _embedded: { records: Array.from({ length: 200 }, (_, i) => ({ id: String(from + i) })) },
      _links: { next: { href: `${BASE}/accounts/${ID}/offers?cursor=${from + 199}` } },
    });
    const provider = horizonKeyProvider({
      baseUrl: BASE,
      networkPassphrase: Networks.TESTNET,
      maxOffers: 300,
      fetch: fakeFetch({
        "/": root,
        [`/accounts/${ID}`]: { balances: [], data: {} },
        [`/accounts/${ID}/offers?limit=200&order=asc`]: page(1),
        [`/accounts/${ID}/offers?cursor=200`]: page(201),
      }),
    });
    expect((await provider.keys(ID)).offerIds).toHaveLength(300);
  });
});
