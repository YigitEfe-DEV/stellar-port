import { parseSep11Asset } from "../asset.js";

/**
 * Who knows which ledger keys an account owns.
 *
 * Stellar RPC can read a ledger entry only by its key. An account's trustlines,
 * data entries, offers and pool-share trustlines are separate entries whose keys
 * RPC cannot list. An AccountDataProvider supplies those keys; Port then reads
 * every value from RPC in one snapshot and checks the result against the
 * account's own `numSubEntries` (ADR-002 §3, §4).
 *
 * A provider therefore never supplies balances, only keys. A stale or partial
 * provider can make an answer `incomplete`, never wrong.
 */

export interface AccountKeys {
  /** Issued assets with a trustline, SEP-11 `CODE:ISSUER`. */
  readonly trustlines: readonly string[];
  /** Liquidity pool ids (64 hex) the account holds a pool-share trustline for. */
  readonly liquidityPools: readonly string[];
  /** Data entry names (UTF-8, at most 64 bytes). */
  readonly dataNames: readonly string[];
  /** Offer ids as decimal strings. */
  readonly offerIds: readonly string[];
}

export interface KeyEnumeration extends AccountKeys {
  /** Which providers contributed, for the completeness report. */
  readonly providers: readonly string[];
  /** The latest ledger the enumeration reflects, when the provider knows it. */
  readonly asOfLedger?: number;
}

export interface AccountDataProvider {
  /** A short name shown in `port_completeness.providers`. */
  readonly name: string;
  /** The network passphrase the provider serves; checked against Port's. */
  readonly networkPassphrase?: string;
  keys(account: string): Promise<KeyEnumeration>;
}

export const EMPTY_KEYS: AccountKeys = { trustlines: [], liquidityPools: [], dataNames: [], offerIds: [] };

/**
 * Keys from configuration: the same trustline assets probed for every account.
 * This is what `--trustline-asset` used to do inline.
 */
export function staticKeyProvider(trustlineAssets: readonly string[]): AccountDataProvider {
  for (const text of trustlineAssets) {
    const parsed = parseSep11Asset(text);
    if (!parsed || parsed.asset_type === "native") {
      throw new Error("trustlineAssets: not an issued SEP-11 asset: " + text);
    }
  }
  const trustlines = [...new Set(trustlineAssets)];
  return {
    name: "static",
    keys: async () => ({ ...EMPTY_KEYS, trustlines, providers: ["static"] }),
  };
}

/**
 * Union of several providers. A provider that fails is skipped and named in
 * `failed`, so the answer degrades to `incomplete` instead of an error.
 */
export function combineProviders(providers: readonly AccountDataProvider[]): AccountDataProvider & {
  keysWithFailures(account: string): Promise<KeyEnumeration & { failed: string[] }>;
} {
  const keysWithFailures = async (account: string) => {
    const results = await Promise.allSettled(providers.map((p) => p.keys(account)));
    const sets = { trustlines: new Set<string>(), liquidityPools: new Set<string>(), dataNames: new Set<string>(), offerIds: new Set<string>() };
    const used: string[] = [];
    const failed: string[] = [];
    let asOfLedger: number | undefined;
    results.forEach((result, i) => {
      const name = (providers[i] as AccountDataProvider).name;
      if (result.status === "rejected") {
        failed.push(name);
        return;
      }
      used.push(...result.value.providers);
      for (const key of Object.keys(sets) as Array<keyof typeof sets>) {
        for (const value of result.value[key]) sets[key].add(value);
      }
      if (result.value.asOfLedger !== undefined) {
        asOfLedger = asOfLedger === undefined ? result.value.asOfLedger : Math.min(asOfLedger, result.value.asOfLedger);
      }
    });
    return {
      trustlines: [...sets.trustlines],
      liquidityPools: [...sets.liquidityPools],
      dataNames: [...sets.dataNames],
      offerIds: [...sets.offerIds],
      providers: used,
      failed,
      ...(asOfLedger !== undefined ? { asOfLedger } : {}),
    };
  };
  return {
    name: providers.map((p) => p.name).join("+") || "none",
    keys: keysWithFailures,
    keysWithFailures,
  };
}

/** Refuse a provider configured for another network. */
export function checkProviderNetwork(provider: AccountDataProvider, networkPassphrase: string | undefined): void {
  if (provider.networkPassphrase !== undefined && networkPassphrase !== undefined && provider.networkPassphrase !== networkPassphrase) {
    throw new Error(
      `account data provider "${provider.name}" serves "${provider.networkPassphrase}", Port runs on "${networkPassphrase}"`,
    );
  }
}
