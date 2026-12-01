import { StrKey } from "@stellar/stellar-sdk";
import { badRequest, notFound, PortError } from "../errors.js";
import type { RpcBackend } from "../rpc.js";
import { completenessOf, type Completeness } from "./completeness.js";
import { combineProviders, type AccountDataProvider } from "./provider.js";
import { accountRecord, type HorizonAccountRecord } from "./record.js";
import { readAccountSnapshot } from "./snapshot.js";

/** A Horizon account record plus Port's completeness report (not a Horizon field). */
export type PortAccount = HorizonAccountRecord & { readonly port_completeness: Completeness };

export const INVALID_ACCOUNT_ID = "Account ID must start with `G` and contain 56 alphanum characters";

export interface LoadAccountOptions {
  readonly providers: readonly AccountDataProvider[];
  /** `error` answers 501 when the subentry count is not fully explained. */
  readonly incompleteAccounts?: "mark" | "error";
}

/**
 * GET /accounts/{id}: keys from the providers, values from one RPC snapshot,
 * completeness from the subentry count, close time of the last modification
 * when RPC still has that ledger.
 */
export async function loadAccount(
  backend: Pick<RpcBackend, "getLedgerEntries" | "getLedgers">,
  id: string,
  options: LoadAccountOptions,
): Promise<PortAccount> {
  if (!StrKey.isValidEd25519PublicKey(id)) {
    throw badRequest("account_id", INVALID_ACCOUNT_ID);
  }
  const keys = await combineProviders(options.providers).keysWithFailures(id);
  const snapshot = await readAccountSnapshot(backend, id, keys);
  if (!snapshot) {
    throw notFound();
  }

  const lastModifiedTime = await ledgerCloseTime(backend, snapshot.account.lastModifiedLedger);
  const completeness = completenessOf(snapshot, {
    providers: keys.providers,
    failedProviders: keys.failed,
    unavailableFields: lastModifiedTime === undefined ? ["last_modified_time"] : [],
  });
  if (completeness.balances === "incomplete" && options.incompleteAccounts === "error") {
    throw new PortError(501, "Incomplete Account Data", {
      detail: "Port could not find every subentry of this account, so its balance list may be missing trustlines.",
      extras: {
        subentry_count: String(completeness.subentries.total),
        subentries_found: String(completeness.subentries.accounted),
      },
    });
  }
  return {
    ...accountRecord(id, snapshot, lastModifiedTime !== undefined ? { lastModifiedTime } : {}),
    port_completeness: completeness,
  };
}

/** The close time of a ledger as Horizon formats it, or undefined outside the RPC window. */
export async function ledgerCloseTime(
  backend: Pick<RpcBackend, "getLedgers">,
  sequence: number,
): Promise<string | undefined> {
  if (!backend.getLedgers || sequence <= 0) return undefined;
  try {
    const page = await backend.getLedgers({ startLedger: sequence, limit: 1 });
    const ledger = page.ledgers[0];
    if (!ledger || ledger.sequence !== sequence) return undefined;
    return new Date(Number(ledger.ledgerCloseTime) * 1000).toISOString().replace(".000Z", "Z");
  } catch {
    return undefined;
  }
}
