import {
  AuthClawbackEnabledFlag,
  AuthImmutableFlag,
  AuthRequiredFlag,
  AuthRevocableFlag,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { formatStroops } from "../amount.js";
import { parseSep11Asset } from "../asset.js";
import type { AccountSnapshot } from "./snapshot.js";
import { accountIdString } from "./snapshot.js";

/**
 * The Horizon account record, built from an AccountSnapshot.
 *
 * Field presence follows horizon-testnet as observed on 2026-12-02: optional
 * fields (`sequence_ledger`, `sequence_time`, `sponsor`, `home_domain`,
 * `inflation_destination`, `is_clawback_enabled`) are omitted when unset, not
 * written as null or false.
 */

export interface HorizonBalance {
  readonly balance: string;
  readonly limit?: string;
  readonly buying_liabilities?: string;
  readonly selling_liabilities?: string;
  readonly last_modified_ledger?: number;
  readonly is_authorized?: boolean;
  readonly is_authorized_to_maintain_liabilities?: boolean;
  readonly is_clawback_enabled?: true;
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly liquidity_pool_id?: string;
  readonly sponsor?: string;
}

export interface HorizonSigner {
  readonly weight: number;
  readonly key: string;
  readonly type: string;
  readonly sponsor?: string;
}

export interface HorizonAccountRecord {
  readonly id: string;
  readonly account_id: string;
  readonly sequence: string;
  readonly sequence_ledger?: number;
  readonly sequence_time?: string;
  readonly subentry_count: number;
  readonly inflation_destination?: string;
  readonly home_domain?: string;
  readonly last_modified_ledger: number;
  readonly last_modified_time?: string;
  readonly thresholds: { readonly low_threshold: number; readonly med_threshold: number; readonly high_threshold: number };
  readonly flags: {
    readonly auth_required: boolean;
    readonly auth_revocable: boolean;
    readonly auth_immutable: boolean;
    readonly auth_clawback_enabled: boolean;
  };
  readonly balances: readonly HorizonBalance[];
  readonly signers: readonly HorizonSigner[];
  readonly data: Readonly<Record<string, string>>;
  readonly num_sponsoring: number;
  readonly num_sponsored: number;
  readonly sponsor?: string;
  readonly paging_token: string;
}

/** Trustline flags (stellar-core `TrustLineFlags`). */
const TL_AUTHORIZED = 1;
const TL_MAINTAIN_LIABILITIES = 2;
const TL_CLAWBACK_ENABLED = 4;

/**
 * Horizon orders trustlines by asset code in a case-insensitive collation
 * (testnet: `BTC, ETH, LTC, mZAR, mZMW, USDC`), then by issuer. Byte order
 * would put `USDC` before `mZAR`.
 */
const collator = new Intl.Collator("en-US", { sensitivity: "base", numeric: false });

export function accountRecord(id: string, snapshot: AccountSnapshot, options: { lastModifiedTime?: string } = {}): HorizonAccountRecord {
  const entry = snapshot.account.entry;
  const ext = accountExtensions(entry);

  const trustlines = [...snapshot.trustlines].sort((a, b) => {
    const x = parseSep11Asset(a.asset);
    const y = parseSep11Asset(b.asset);
    return (
      collator.compare(x?.asset_code ?? "", y?.asset_code ?? "") ||
      (x?.asset_code ?? "").localeCompare(y?.asset_code ?? "") ||
      (x?.asset_issuer ?? "").localeCompare(y?.asset_issuer ?? "")
    );
  });
  const pools = [...snapshot.poolShares].sort((a, b) => a.poolId.localeCompare(b.poolId));

  const balances: HorizonBalance[] = [];
  for (const t of trustlines) {
    const asset = parseSep11Asset(t.asset);
    if (!asset) continue;
    balances.push({
      balance: formatStroops(BigInt(t.entry.balance)),
      limit: formatStroops(BigInt(t.entry.limit)),
      ...trustlineLiabilities(t.entry),
      // Horizon writes the sponsor right after the liabilities.
      ...(t.sponsor !== undefined ? { sponsor: t.sponsor } : {}),
      last_modified_ledger: t.lastModifiedLedger,
      ...trustlineFlags(t.entry.flags),
      asset_type: asset.asset_type,
      asset_code: asset.asset_code as string,
      asset_issuer: asset.asset_issuer as string,
    });
  }
  for (const p of pools) {
    balances.push({
      balance: formatStroops(BigInt(p.entry.balance)),
      limit: formatStroops(BigInt(p.entry.limit)),
      ...(p.sponsor !== undefined ? { sponsor: p.sponsor } : {}),
      last_modified_ledger: p.lastModifiedLedger,
      ...trustlineFlags(p.entry.flags),
      asset_type: "liquidity_pool_shares",
      liquidity_pool_id: p.poolId,
    });
  }
  balances.push({
    balance: formatStroops(BigInt(entry.balance)),
    buying_liabilities: formatStroops(ext.liabilities.buying),
    selling_liabilities: formatStroops(ext.liabilities.selling),
    asset_type: "native",
  });

  const thresholds = Buffer.from(entry.thresholds.toBytes());
  const signers: HorizonSigner[] = entry.signers.map((signer, i) => {
    const sponsor = ext.signerSponsors[i];
    return { weight: signer.weight, ...signerKey(signer.key), ...(sponsor ? { sponsor } : {}) };
  });
  // Horizon lists the master key last, even with weight 0.
  signers.push({ weight: thresholds[0] ?? 0, key: id, type: "ed25519_public_key" });

  const data: Record<string, string> = {};
  for (const d of [...snapshot.data].sort((a, b) => a.name.localeCompare(b.name))) {
    data[d.name] = Buffer.from(d.entry.dataValue.toBytes()).toString("base64");
  }

  const homeDomain = entry.homeDomain.toString();
  return {
    id,
    account_id: id,
    sequence: BigInt(entry.seqNum).toString(),
    ...(ext.seqLedger !== undefined ? { sequence_ledger: ext.seqLedger, sequence_time: ext.seqTime as string } : {}),
    subentry_count: Number(entry.numSubEntries),
    ...(entry.inflationDest ? { inflation_destination: accountIdString(entry.inflationDest) } : {}),
    ...(homeDomain !== "" ? { home_domain: homeDomain } : {}),
    last_modified_ledger: snapshot.account.lastModifiedLedger,
    ...(options.lastModifiedTime !== undefined ? { last_modified_time: options.lastModifiedTime } : {}),
    thresholds: {
      low_threshold: thresholds[1] ?? 0,
      med_threshold: thresholds[2] ?? 0,
      high_threshold: thresholds[3] ?? 0,
    },
    flags: {
      auth_required: (entry.flags & AuthRequiredFlag) !== 0,
      auth_revocable: (entry.flags & AuthRevocableFlag) !== 0,
      auth_immutable: (entry.flags & AuthImmutableFlag) !== 0,
      auth_clawback_enabled: (entry.flags & AuthClawbackEnabledFlag) !== 0,
    },
    balances,
    signers,
    data,
    num_sponsoring: ext.numSponsoring,
    num_sponsored: ext.numSponsored,
    ...(snapshot.account.sponsor !== undefined ? { sponsor: snapshot.account.sponsor } : {}),
    paging_token: id,
  };
}

interface AccountExt {
  liabilities: { buying: bigint; selling: bigint };
  numSponsored: number;
  numSponsoring: number;
  signerSponsors: Array<string | undefined>;
  seqLedger?: number;
  seqTime?: string;
}

/** Walk AccountEntry ext v1 (liabilities) → v2 (sponsorship) → v3 (sequence ledger/time). */
function accountExtensions(entry: xdr.AccountEntry): AccountExt {
  const out: AccountExt = { liabilities: { buying: 0n, selling: 0n }, numSponsored: 0, numSponsoring: 0, signerSponsors: [] };
  if (entry.ext.type !== "v1") return out;
  const v1 = entry.ext.v1;
  out.liabilities = { buying: BigInt(v1.liabilities.buying), selling: BigInt(v1.liabilities.selling) };
  if (v1.ext.type !== "v2") return out;
  const v2 = v1.ext.v2;
  out.numSponsored = Number(v2.numSponsored);
  out.numSponsoring = Number(v2.numSponsoring);
  out.signerSponsors = v2.signerSponsoringIDs.map((id) => (id ? accountIdString(id) : undefined));
  if (v2.ext.type !== "v3") return out;
  out.seqLedger = Number(v2.ext.v3.seqLedger);
  out.seqTime = BigInt(v2.ext.v3.seqTime).toString();
  return out;
}

function trustlineLiabilities(tl: xdr.TrustLineEntry): { buying_liabilities: string; selling_liabilities: string } {
  const l = tl.ext.type === "v1" ? tl.ext.v1.liabilities : { buying: 0n, selling: 0n };
  return { buying_liabilities: formatStroops(BigInt(l.buying)), selling_liabilities: formatStroops(BigInt(l.selling)) };
}

function trustlineFlags(flags: number) {
  return {
    is_authorized: (flags & TL_AUTHORIZED) !== 0,
    is_authorized_to_maintain_liabilities: (flags & (TL_AUTHORIZED | TL_MAINTAIN_LIABILITIES)) !== 0,
    ...((flags & TL_CLAWBACK_ENABLED) !== 0 ? { is_clawback_enabled: true as const } : {}),
  };
}

/** Horizon's key and type for each signer kind. */
function signerKey(key: xdr.SignerKey): { key: string; type: string } {
  switch (key.type) {
    case "signerKeyTypeEd25519":
      return { key: StrKey.encodeEd25519PublicKey(Buffer.from(key.ed25519.toBytes())), type: "ed25519_public_key" };
    case "signerKeyTypePreAuthTx":
      return { key: StrKey.encodePreAuthTx(Buffer.from(key.preAuthTx.toBytes())), type: "preauth_tx" };
    case "signerKeyTypeHashX":
      return { key: StrKey.encodeSha256Hash(Buffer.from(key.hashX.toBytes())), type: "sha256_hash" };
    case "signerKeyTypeEd25519SignedPayload":
      return { key: StrKey.encodeSignedPayload(Buffer.from(key.ed25519SignedPayload.toXDR())), type: "ed25519_signed_payload" };
    default:
      return { key: (key as xdr.SignerKey).toXDR("base64"), type: "unknown" };
  }
}
