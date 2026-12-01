import { StrKey } from "@stellar/stellar-sdk";

/** An asset in Horizon's field layout. */
export interface HorizonAsset {
  readonly asset_type: "native" | "credit_alphanum4" | "credit_alphanum12";
  readonly asset_code?: string;
  readonly asset_issuer?: string;
}

/**
 * Parse the SEP-11 asset string that CAP-67 puts in the last topic of an asset
 * event: `native` or `CODE:ISSUER`. Returns undefined for anything else, so an
 * unknown shape is never reported as native (ADR-002).
 */
export function parseSep11Asset(text: string): HorizonAsset | undefined {
  if (text === "native") {
    return { asset_type: "native" };
  }
  const match = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(text);
  if (!match) {
    return undefined;
  }
  const [, code, issuer] = match as unknown as [string, string, string];
  if (!StrKey.isValidEd25519PublicKey(issuer)) {
    return undefined;
  }
  return {
    asset_type: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    asset_code: code,
    asset_issuer: issuer,
  };
}

/** The SEP-11 string of a Horizon asset. */
export function sep11Of(asset: HorizonAsset): string {
  return asset.asset_type === "native" ? "native" : asset.asset_code + ":" + asset.asset_issuer;
}
