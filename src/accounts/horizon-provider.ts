import { EMPTY_KEYS, type AccountDataProvider, type KeyEnumeration } from "./provider.js";

/**
 * Account subentry keys from a Horizon instance: a temporary migration source
 * (ADR-001 §7).
 *
 * Only key names are taken from Horizon: asset codes and issuers, pool ids,
 * data names, offer ids. Every balance, flag and value still comes from Stellar
 * RPC, and the subentry count still decides completeness, so a lagging or
 * wrong Horizon can make an answer incomplete but never change a number.
 * The provider is named `horizon-temporary` in every answer that used it.
 */

export interface HorizonProviderOptions {
  /** e.g. https://horizon-testnet.stellar.org */
  readonly baseUrl: string;
  /** Checked against Horizon's root document before first use. */
  readonly networkPassphrase: string;
  /** Stop listing offers after this many (default 2 000); the count check covers the rest. */
  readonly maxOffers?: number;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export const HORIZON_PROVIDER_NAME = "horizon-temporary";

export function horizonKeyProvider(options: HorizonProviderOptions): AccountDataProvider {
  const base = new URL(options.baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new Error("horizonKeyProvider: baseUrl must be http(s)");
  }
  const origin = base.origin;
  const prefix = base.pathname.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const maxOffers = options.maxOffers ?? 2000;
  let networkChecked: Promise<void> | undefined;

  async function get(url: string): Promise<{ status: number; body: unknown; latestLedger?: number }> {
    // Never follow a link to another origin, whatever Horizon returns.
    if (new URL(url).origin !== origin) {
      throw new Error("horizonKeyProvider: refusing to follow a link off " + origin);
    }
    const response = await doFetch(url, {
      headers: { accept: "application/hal+json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const latest = Number(response.headers.get("latest-ledger"));
    return {
      status: response.status,
      body: response.status === 200 ? await response.json() : undefined,
      ...(Number.isInteger(latest) && latest > 0 ? { latestLedger: latest } : {}),
    };
  }

  function checkNetwork(): Promise<void> {
    networkChecked ??= get(origin + prefix + "/").then(({ body }) => {
      const passphrase = (body as { network_passphrase?: string } | undefined)?.network_passphrase;
      if (passphrase !== options.networkPassphrase) {
        networkChecked = undefined;
        throw new Error(`horizonKeyProvider: Horizon serves "${passphrase}", expected "${options.networkPassphrase}"`);
      }
    });
    return networkChecked;
  }

  return {
    name: HORIZON_PROVIDER_NAME,
    networkPassphrase: options.networkPassphrase,
    async keys(account: string): Promise<KeyEnumeration> {
      await checkNetwork();
      const accountUrl = `${origin}${prefix}/accounts/${encodeURIComponent(account)}`;
      const res = await get(accountUrl);
      if (res.status === 404) {
        return { ...EMPTY_KEYS, providers: [HORIZON_PROVIDER_NAME], ...(res.latestLedger ? { asOfLedger: res.latestLedger } : {}) };
      }
      if (res.status !== 200) {
        throw new Error("horizonKeyProvider: account request answered " + res.status);
      }
      const body = res.body as {
        balances?: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string; liquidity_pool_id?: string }>;
        data?: Record<string, string>;
      };
      const trustlines: string[] = [];
      const liquidityPools: string[] = [];
      for (const b of body.balances ?? []) {
        if ((b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") && b.asset_code && b.asset_issuer) {
          trustlines.push(`${b.asset_code}:${b.asset_issuer}`);
        } else if (b.asset_type === "liquidity_pool_shares" && b.liquidity_pool_id) {
          liquidityPools.push(b.liquidity_pool_id);
        }
      }

      const offerIds: string[] = [];
      let next: string | undefined = `${accountUrl}/offers?limit=200&order=asc`;
      while (next && offerIds.length < maxOffers) {
        const page = await get(next);
        if (page.status !== 200) break;
        const pageBody = page.body as { _embedded?: { records?: Array<{ id: string }> }; _links?: { next?: { href?: string } } };
        const records = pageBody._embedded?.records ?? [];
        offerIds.push(...records.map((r) => r.id));
        next = records.length === 200 ? pageBody._links?.next?.href : undefined;
      }

      return {
        trustlines,
        liquidityPools,
        dataNames: Object.keys(body.data ?? {}),
        offerIds: offerIds.slice(0, maxOffers),
        providers: [HORIZON_PROVIDER_NAME],
        ...(res.latestLedger ? { asOfLedger: res.latestLedger } : {}),
      };
    },
  };
}
