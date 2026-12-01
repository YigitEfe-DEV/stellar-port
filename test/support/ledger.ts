import { Asset, Keypair, LiquidityPoolId, xdr } from "@stellar/stellar-sdk";
import type { LedgerEntryResult, RpcBackend } from "../../src/rpc.js";

/** Builders for ledger entries in SDK 17's XDR API, and a key → entry backend. */

export interface StoredEntry {
  val: xdr.LedgerEntryData;
  lastModified?: number;
  sponsor?: string;
}

export function accountEntry(
  id: string,
  fields: {
    balance?: bigint;
    seq?: bigint;
    numSubEntries?: number;
    signers?: Array<{ key: string; weight: number }>;
    thresholds?: [number, number, number, number];
    flags?: number;
    homeDomain?: string;
    liabilities?: [bigint, bigint];
    sponsorship?: { numSponsored: number; numSponsoring: number; signerSponsors?: Array<string | null> };
    seqLedger?: number;
    seqTime?: bigint;
  } = {},
): xdr.LedgerEntryData {
  const signers = (fields.signers ?? []).map(
    (s) => new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(Keypair.fromPublicKey(s.key).rawPublicKey()), weight: s.weight }),
  );
  let ext = xdr.AccountEntryExt.v0();
  if (fields.liabilities || fields.sponsorship || fields.seqLedger !== undefined) {
    const [buying, selling] = fields.liabilities ?? [0n, 0n];
    let v1Ext = xdr.AccountEntryExtensionV1Ext.v0();
    if (fields.sponsorship || fields.seqLedger !== undefined) {
      const sp = fields.sponsorship ?? { numSponsored: 0, numSponsoring: 0 };
      const v2Ext =
        fields.seqLedger !== undefined
          ? xdr.AccountEntryExtensionV2Ext.v3(
              new xdr.AccountEntryExtensionV3({
                ext: xdr.ExtensionPoint.v0(),
                seqLedger: fields.seqLedger,
                seqTime: fields.seqTime ?? 0n,
              }),
            )
          : xdr.AccountEntryExtensionV2Ext.v0();
      v1Ext = xdr.AccountEntryExtensionV1Ext.v2(
        new xdr.AccountEntryExtensionV2({
          numSponsored: sp.numSponsored,
          numSponsoring: sp.numSponsoring,
          signerSponsoringIDs: (sp.signerSponsors ?? signers.map(() => null)).map((g) =>
            g ? Keypair.fromPublicKey(g).xdrPublicKey() : null,
          ),
          ext: v2Ext,
        }),
      );
    }
    ext = xdr.AccountEntryExt.v1(
      new xdr.AccountEntryExtensionV1({ liabilities: new xdr.Liabilities({ buying, selling }), ext: v1Ext }),
    );
  }
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(id).xdrPublicKey(),
      balance: fields.balance ?? 100_000_000n,
      seqNum: fields.seq ?? 123n,
      numSubEntries: fields.numSubEntries ?? 0,
      inflationDest: null,
      flags: fields.flags ?? 0,
      homeDomain: fields.homeDomain ?? "",
      thresholds: Buffer.from(fields.thresholds ?? [1, 0, 0, 0]),
      signers,
      ext,
    }),
  );
}

export function trustlineEntry(
  id: string,
  asset: Asset | string,
  fields: { balance?: bigint; limit?: bigint; flags?: number; liabilities?: [bigint, bigint] } = {},
): xdr.LedgerEntryData {
  const tlAsset =
    typeof asset === "string" ? new LiquidityPoolId(asset).toXDRObject() : asset.toTrustLineXDRObject();
  return xdr.LedgerEntryData.trustline(
    new xdr.TrustLineEntry({
      accountId: Keypair.fromPublicKey(id).xdrPublicKey(),
      asset: tlAsset,
      balance: fields.balance ?? 0n,
      limit: fields.limit ?? 9_223_372_036_854_775_807n,
      flags: fields.flags ?? 1,
      ext: fields.liabilities
        ? xdr.TrustLineEntryExt.v1(
            new xdr.TrustLineEntryV1({
              liabilities: new xdr.Liabilities({ buying: fields.liabilities[0], selling: fields.liabilities[1] }),
              ext: xdr.TrustLineEntryV1Ext.v0(),
            }),
          )
        : xdr.TrustLineEntryExt.v0(),
    }),
  );
}

export function dataEntry(id: string, name: string, value: Buffer): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.data(
    new xdr.DataEntry({ accountId: Keypair.fromPublicKey(id).xdrPublicKey(), dataName: name, dataValue: value, ext: xdr.DataEntryExt.v0() }),
  );
}

export function offerEntry(id: string, offerId: bigint): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.offer(
    new xdr.OfferEntry({
      sellerId: Keypair.fromPublicKey(id).xdrPublicKey(),
      offerId,
      selling: Asset.native().toXDRObject(),
      buying: new Asset("USD", Keypair.random().publicKey()).toXDRObject(),
      amount: 1n,
      price: new xdr.Price({ n: 1, d: 1 }),
      flags: 0,
      ext: xdr.OfferEntryExt.v0(),
    }),
  );
}

/** The ledger key of an entry, as RPC would index it. */
export function keyOf(val: xdr.LedgerEntryData): string {
  switch (val.type) {
    case "account":
      return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: val.account.accountId })).toXDR("base64");
    case "trustline":
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({ accountId: val.trustLine.accountId, asset: val.trustLine.asset }),
      ).toXDR("base64");
    case "data":
      return xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: val.data.accountId, dataName: val.data.dataName })).toXDR("base64");
    case "offer":
      return xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: val.offer.sellerId, offerId: val.offer.offerId })).toXDR("base64");
    default:
      throw new Error("unsupported entry type " + val.type);
  }
}

/** A getLedgerEntries backend over stored entries, enforcing RPC's 200-key limit. */
export class EntryBackend implements Pick<RpcBackend, "getLedgerEntries"> {
  readonly stored = new Map<string, StoredEntry>();
  calls = 0;
  /** Ledger reported by each successive call; the last value repeats. */
  ledgers: number[] = [1000];

  put(...entries: Array<xdr.LedgerEntryData | StoredEntry>): this {
    for (const e of entries) {
      const stored = e instanceof xdr.LedgerEntryData ? { val: e } : e;
      this.stored.set(keyOf(stored.val), stored);
    }
    return this;
  }

  async getLedgerEntries(...keys: xdr.LedgerKey[]) {
    if (keys.length > 200) throw new Error("key count exceeds maximum supported (200)");
    const latestLedger = this.ledgers[Math.min(this.calls, this.ledgers.length - 1)] as number;
    this.calls++;
    const entries: LedgerEntryResult[] = [];
    for (const key of keys) {
      const s = this.stored.get(key.toXDR("base64"));
      if (!s) continue;
      entries.push({
        key,
        val: s.val,
        lastModifiedLedgerSeq: s.lastModified ?? 900,
        ...(s.sponsor
          ? {
              ext: xdr.LedgerEntryExt.v1(
                new xdr.LedgerEntryExtensionV1({ sponsoringId: Keypair.fromPublicKey(s.sponsor).xdrPublicKey(), ext: xdr.LedgerEntryExtensionV1Ext.v0() }),
              ),
            }
          : {}),
      });
    }
    return { entries, latestLedger };
  }
}
