import { Asset, Keypair, LiquidityPoolId, StrKey, xdr } from "@stellar/stellar-sdk";
import { parseSep11Asset } from "../asset.js";
import { PortError } from "../errors.js";
import type { LedgerEntryResult, RpcBackend } from "../rpc.js";
import type { AccountKeys } from "./provider.js";

/**
 * Every entry Port knows the key of for one account, read at one ledger.
 *
 * getLedgerEntries takes at most 200 keys (RPC 30.0.1: "key count (201)
 * exceeds maximum supported (200)"). Larger accounts need several calls, and
 * ADR-002 §3 forbids mixing ledgers, so the calls are retried until they all
 * report the same latest ledger.
 */

export const MAX_KEYS_PER_CALL = 200;

export interface EntryRef<T> {
  readonly entry: T;
  readonly lastModifiedLedger: number;
  /** The sponsoring account, from the ledger entry extension. */
  readonly sponsor?: string;
}

export interface AccountSnapshot {
  readonly asOfLedger: number;
  readonly account: EntryRef<xdr.AccountEntry>;
  /** Issued-asset trustlines that exist, keyed by SEP-11 asset. */
  readonly trustlines: ReadonlyArray<EntryRef<xdr.TrustLineEntry> & { readonly asset: string }>;
  /** Pool-share trustlines that exist. */
  readonly poolShares: ReadonlyArray<EntryRef<xdr.TrustLineEntry> & { readonly poolId: string }>;
  readonly data: ReadonlyArray<EntryRef<xdr.DataEntry> & { readonly name: string }>;
  /** Offers that exist; only counted, Horizon's account record does not list them. */
  readonly offers: number;
}

/** Read an account and every listed subentry at one ledger; null if the account does not exist. */
export async function readAccountSnapshot(
  backend: Pick<RpcBackend, "getLedgerEntries">,
  id: string,
  keys: AccountKeys,
  options: { attempts?: number } = {},
): Promise<AccountSnapshot | null> {
  const accountId = Keypair.fromPublicKey(id).xdrPublicKey();
  const accountKey = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));

  type Kind = { kind: "account" } | { kind: "trustline"; asset: string } | { kind: "pool"; poolId: string } | { kind: "data"; name: string } | { kind: "offer" };
  const wanted: Array<{ key: xdr.LedgerKey; kind: Kind }> = [{ key: accountKey, kind: { kind: "account" } }];

  for (const text of new Set(keys.trustlines)) {
    const parsed = parseSep11Asset(text);
    if (!parsed || parsed.asset_type === "native") continue;
    const asset = new Asset(parsed.asset_code as string, parsed.asset_issuer as string);
    wanted.push({
      key: xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: asset.toTrustLineXDRObject() })),
      kind: { kind: "trustline", asset: text },
    });
  }
  for (const poolId of new Set(keys.liquidityPools)) {
    if (!/^[0-9a-f]{64}$/.test(poolId)) continue;
    wanted.push({
      key: xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({ accountId, asset: new LiquidityPoolId(poolId).toXDRObject() }),
      ),
      kind: { kind: "pool", poolId },
    });
  }
  for (const name of new Set(keys.dataNames)) {
    if (Buffer.byteLength(name, "utf8") > 64) continue;
    wanted.push({
      key: xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId, dataName: name })),
      kind: { kind: "data", name },
    });
  }
  for (const offerId of new Set(keys.offerIds)) {
    if (!/^\d{1,19}$/.test(offerId)) continue;
    wanted.push({
      key: xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: accountId, offerId: BigInt(offerId) })),
      kind: { kind: "offer" },
    });
  }

  const { entries, latestLedger } = await readConsistent(backend, wanted.map((w) => w.key), options.attempts ?? 3);
  const byKey = new Map(entries.map((e) => [e.key.toXDR("base64"), e]));
  const found = wanted.map((w) => ({ ...w, result: byKey.get(w.key.toXDR("base64")) }));

  const account = found[0]?.result;
  if (!account || account.val.type !== "account") {
    return null;
  }

  const snapshot: {
    trustlines: Array<EntryRef<xdr.TrustLineEntry> & { asset: string }>;
    poolShares: Array<EntryRef<xdr.TrustLineEntry> & { poolId: string }>;
    data: Array<EntryRef<xdr.DataEntry> & { name: string }>;
    offers: number;
  } = { trustlines: [], poolShares: [], data: [], offers: 0 };

  for (const { kind, result } of found.slice(1)) {
    if (!result) continue;
    const meta = refMeta(result);
    if (kind.kind === "trustline" && result.val.type === "trustline") {
      snapshot.trustlines.push({ entry: result.val.trustLine, ...meta, asset: kind.asset });
    } else if (kind.kind === "pool" && result.val.type === "trustline") {
      snapshot.poolShares.push({ entry: result.val.trustLine, ...meta, poolId: kind.poolId });
    } else if (kind.kind === "data" && result.val.type === "data") {
      snapshot.data.push({ entry: result.val.data, ...meta, name: kind.name });
    } else if (kind.kind === "offer" && result.val.type === "offer") {
      snapshot.offers += 1;
    }
  }

  return { asOfLedger: latestLedger, account: { entry: account.val.account, ...refMeta(account) }, ...snapshot };
}

function refMeta(result: LedgerEntryResult): { lastModifiedLedger: number; sponsor?: string } {
  const sponsor = sponsorOf(result.ext);
  return { lastModifiedLedger: result.lastModifiedLedgerSeq ?? 0, ...(sponsor !== undefined ? { sponsor } : {}) };
}

/** The sponsoring account in a LedgerEntryExt v1, when there is one. */
export function sponsorOf(ext: xdr.LedgerEntryExt | undefined): string | undefined {
  if (!ext || ext.type !== "v1") return undefined;
  const id = ext.v1.sponsoringId;
  return id ? accountIdString(id) : undefined;
}

/** A G... address from an XDR AccountID (PublicKey has a single ed25519 arm). */
export function accountIdString(id: xdr.PublicKey): string {
  return StrKey.encodeEd25519PublicKey(Buffer.from(id.ed25519.toBytes()));
}

async function readConsistent(
  backend: Pick<RpcBackend, "getLedgerEntries">,
  keys: xdr.LedgerKey[],
  attempts: number,
): Promise<{ entries: LedgerEntryResult[]; latestLedger: number }> {
  const chunks: xdr.LedgerKey[][] = [];
  for (let i = 0; i < keys.length; i += MAX_KEYS_PER_CALL) {
    chunks.push(keys.slice(i, i + MAX_KEYS_PER_CALL));
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pages = await Promise.all(chunks.map((chunk) => backend.getLedgerEntries(...chunk)));
    const ledgers = new Set(pages.map((p) => p.latestLedger));
    if (ledgers.size === 1) {
      return { entries: pages.flatMap((p) => [...p.entries]), latestLedger: pages[0]?.latestLedger ?? 0 };
    }
  }
  throw new PortError(503, "Inconsistent Snapshot", {
    type: "service_unavailable",
    detail: "The account has more subentries than one RPC call can read, and the ledger advanced between calls. Retry.",
  });
}
