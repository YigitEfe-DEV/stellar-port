/**
 * Field classification for the Parity Engine.
 *
 * This file is deliberately independent of the runtime (src/amount.ts,
 * src/horizon.ts, ...): the engine is an oracle, so it re-states the tiny
 * rules it needs instead of importing the code it is meant to check.
 */

/**
 * Horizon fields that carry an amount as a fixed 7-decimal string
 * (e.g. `"1.0000000"`). A difference here is `incorrect_amount`.
 */
export const AMOUNT_FIELDS: ReadonlySet<string> = new Set([
  "amount",
  "balance",
  "starting_balance",
  "source_amount",
  "source_max",
  "destination_min",
  "destination_amount",
  "limit",
  "buying_liabilities",
  "selling_liabilities",
]);

/** Other fields whose difference is a financial mismatch (assets, parties, hashes, fees). */
const FINANCIAL_FIELDS: ReadonlySet<string> = new Set([
  "asset_type",
  "asset_code",
  "asset_issuer",
  "asset",
  "from",
  "to",
  "funder",
  "account",
  "into",
  "account_id",
  "source_account",
  "sponsor",
  "trustor",
  "trustee",
  "hash",
  "prev_hash",
  "transaction_hash",
  "sequence",
  "source_account_sequence",
  "max_fee",
  "transaction_successful",
  "successful",
  "balances",
]);

const FINANCIAL_PREFIXES = ["asset_", "fee_", "source_asset_", "selling_asset_", "buying_asset_"];
const FINANCIAL_SUFFIXES = ["_hash", "_account"];

/** A Stellar strkey: account (G), muxed account (M) or contract (C). */
const STRKEY = /^[GMC][A-Z2-7]{55}(?:[A-Z2-7]{13})?$/;

/** Horizon's amount format: optional sign, digits, a dot, exactly seven digits. */
const SEVEN_DECIMALS = /^(-?)(\d+)\.(\d{7})$/;

/** True when the field is an amount field. */
export function isAmountField(key: string | undefined): boolean {
  return key !== undefined && AMOUNT_FIELDS.has(key);
}

/**
 * True when a difference at this field is financial: amounts, balances,
 * assets, accounts, hashes, fees. Any string value that is a strkey also
 * counts (e.g. the `id` of an account record).
 */
export function isFinancialField(key: string | undefined, expected: unknown, actual: unknown): boolean {
  if (key !== undefined) {
    if (AMOUNT_FIELDS.has(key) || FINANCIAL_FIELDS.has(key)) return true;
    if (FINANCIAL_PREFIXES.some((p) => key.startsWith(p))) return true;
    if (FINANCIAL_SUFFIXES.some((s) => key.endsWith(s))) return true;
  }
  return isStrkey(expected) || isStrkey(actual);
}

function isStrkey(value: unknown): boolean {
  return typeof value === "string" && STRKEY.test(value);
}

/**
 * Parse a Horizon amount string to stroops, exactly, as a bigint.
 * Returns undefined for anything that is not a 7-decimal string; JSON numbers
 * are never accepted as amounts.
 */
export function stroopsOf(value: unknown): bigint | undefined {
  if (typeof value !== "string") return undefined;
  const match = SEVEN_DECIMALS.exec(value);
  if (!match) return undefined;
  const magnitude = BigInt((match[2] as string) + (match[3] as string));
  return match[1] === "-" ? -magnitude : magnitude;
}
