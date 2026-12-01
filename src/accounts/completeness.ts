import type { AccountSnapshot } from "./snapshot.js";

/**
 * Whether Port saw every subentry of an account (ADR-002 §4).
 *
 * stellar-core counts in `numSubEntries` every extra signer, trustline, data
 * entry and offer, and two for a pool-share trustline (CAP-38). Port reads
 * entries only by the keys its providers listed, so the count is the check:
 * when the entries found explain the count exactly, nothing is missing,
 * whatever the providers claimed. When they do not, the balance and data lists
 * may be missing entries, and the answer says so.
 */

export interface Completeness {
  readonly balances: "complete" | "incomplete";
  readonly data: "complete" | "incomplete";
  /** The ledger every field of the record was read at. */
  readonly as_of_ledger: number;
  readonly subentries: { readonly total: number; readonly accounted: number };
  /** Providers that listed keys for this answer. */
  readonly providers: readonly string[];
  /** Providers that failed; their keys are missing from this answer. */
  readonly failed_providers?: readonly string[];
  /** Horizon fields Port could not fill, e.g. `last_modified_time` outside the RPC window. */
  readonly unavailable_fields?: readonly string[];
}

export function completenessOf(
  snapshot: AccountSnapshot,
  context: { providers: readonly string[]; failedProviders?: readonly string[]; unavailableFields?: readonly string[] },
): Completeness {
  const total = Number(snapshot.account.entry.numSubEntries);
  const accounted =
    snapshot.account.entry.signers.length +
    snapshot.trustlines.length +
    2 * snapshot.poolShares.length +
    snapshot.data.length +
    snapshot.offers;
  const status = accounted === total ? "complete" : "incomplete";
  return {
    balances: status,
    data: status,
    as_of_ledger: snapshot.asOfLedger,
    subentries: { total, accounted },
    providers: [...context.providers],
    ...(context.failedProviders && context.failedProviders.length > 0 ? { failed_providers: [...context.failedProviders] } : {}),
    ...(context.unavailableFields && context.unavailableFields.length > 0 ? { unavailable_fields: [...context.unavailableFields] } : {}),
  };
}
