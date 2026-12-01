import { xdr } from "@stellar/stellar-sdk";
import { accountIdString } from "./snapshot.js";
import { EMPTY_KEYS, type AccountDataProvider, type KeyEnumeration } from "./provider.js";
import type { RpcBackend } from "../rpc.js";

/**
 * A Horizon-independent account key index built from ledger metadata.
 *
 * Every ledger's LedgerCloseMeta lists each ledger entry a transaction read
 * (`state`), created, updated, restored or removed. Watching trustline, data
 * and offer entries in that stream gives, per account, the keys of every
 * subentry touched since ingestion started. A subentry untouched since then is
 * unknown; the subentry count check reports that account as incomplete until
 * the entry is touched or another provider lists it.
 *
 * The store is an interface so week 07 can persist it in PostgreSQL; this
 * module ships the in-memory store.
 */

export type KeyKind = "trustline" | "liquidityPool" | "data" | "offer";

export interface KeyChange {
  readonly op: "add" | "remove" | "remove_account";
  readonly account: string;
  readonly kind?: KeyKind;
  readonly key?: string;
}

export interface KeyStore {
  apply(ledger: number, changes: readonly KeyChange[]): Promise<void>;
  keys(account: string): Promise<Omit<KeyEnumeration, "providers">>;
  coverage(): Promise<{ fromLedger: number; toLedger: number } | null>;
}

const CHANGE_TYPES = new Set(["ledgerEntryCreated", "ledgerEntryUpdated", "ledgerEntryRemoved", "ledgerEntryState", "ledgerEntryRestored"]);

/**
 * Every subentry key change in one ledger's metadata, in document order.
 * Walks only the parts that carry entry changes (tx processing and upgrades),
 * not the transaction set.
 */
export function extractKeyChanges(meta: xdr.LedgerCloseMeta): KeyChange[] {
  const body = (meta as unknown as Record<string, Record<string, unknown>>)[meta.type] ?? {};
  const changes: KeyChange[] = [];
  walk(body.txProcessing, changes);
  walk(body.upgradesProcessing, changes);
  return changes;
}

function walk(node: unknown, out: KeyChange[]): void {
  if (!node || typeof node !== "object" || node instanceof Uint8Array) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return;
  }
  const record = node as Record<string, unknown> & { type?: unknown };
  if (typeof record.type === "string" && CHANGE_TYPES.has(record.type)) {
    const change = fromEntryChange(record as unknown as xdr.LedgerEntryChange);
    if (change) out.push(change);
    return;
  }
  for (const key of Object.keys(record)) {
    if (key !== "type") walk(record[key], out);
  }
}

function fromEntryChange(change: xdr.LedgerEntryChange): KeyChange | undefined {
  if (change.type === "ledgerEntryRemoved") {
    return fromKey(change.removed, "remove");
  }
  const entry =
    change.type === "ledgerEntryCreated"
      ? change.created
      : change.type === "ledgerEntryUpdated"
        ? change.updated
        : change.type === "ledgerEntryState"
          ? change.state
          : change.restored;
  return fromData(entry.data);
}

function fromData(data: xdr.LedgerEntryData): KeyChange | undefined {
  switch (data.type) {
    case "trustline":
      return trustlineChange("add", data.trustLine.accountId, data.trustLine.asset);
    case "data":
      return { op: "add", account: accountIdString(data.data.accountId), kind: "data", key: data.data.dataName.toString() };
    case "offer":
      return { op: "add", account: accountIdString(data.offer.sellerId), kind: "offer", key: BigInt(data.offer.offerId).toString() };
    default:
      return undefined;
  }
}

function fromKey(key: xdr.LedgerKey, op: "remove"): KeyChange | undefined {
  switch (key.type) {
    case "account":
      return { op: "remove_account", account: accountIdString(key.account.accountId) };
    case "trustline":
      return trustlineChange(op, key.trustLine.accountId, key.trustLine.asset);
    case "data":
      return { op, account: accountIdString(key.data.accountId), kind: "data", key: key.data.dataName.toString() };
    case "offer":
      return { op, account: accountIdString(key.offer.sellerId), kind: "offer", key: BigInt(key.offer.offerId).toString() };
    default:
      return undefined;
  }
}

function trustlineChange(op: "add" | "remove", accountId: xdr.PublicKey, asset: xdr.TrustLineAsset): KeyChange | undefined {
  const account = accountIdString(accountId);
  switch (asset.type) {
    case "assetTypeCreditAlphanum4":
    case "assetTypeCreditAlphanum12": {
      const a = asset.type === "assetTypeCreditAlphanum4" ? asset.alphaNum4 : asset.alphaNum12;
      const code = Buffer.from(a.assetCode.toBytes()).toString("latin1").replace(/\0+$/, "");
      return { op, account, kind: "trustline", key: `${code}:${accountIdString(a.issuer)}` };
    }
    case "assetTypePoolShare":
      return { op, account, kind: "liquidityPool", key: Buffer.from(asset.liquidityPoolId.toBytes()).toString("hex") };
    default:
      return undefined;
  }
}

/** The in-memory KeyStore. */
export class MemoryKeyStore implements KeyStore {
  private readonly byAccount = new Map<string, Record<KeyKind, Set<string>>>();
  private range: { fromLedger: number; toLedger: number } | null = null;

  async apply(ledger: number, changes: readonly KeyChange[]): Promise<void> {
    if (this.range && ledger !== this.range.toLedger + 1) {
      throw new Error(`MemoryKeyStore: ledger ${ledger} does not follow ${this.range.toLedger}`);
    }
    for (const c of changes) {
      if (c.op === "remove_account") {
        this.byAccount.delete(c.account);
        continue;
      }
      let sets = this.byAccount.get(c.account);
      if (!sets) {
        if (c.op === "remove") continue;
        sets = { trustline: new Set(), liquidityPool: new Set(), data: new Set(), offer: new Set() };
        this.byAccount.set(c.account, sets);
      }
      if (c.op === "add") sets[c.kind as KeyKind].add(c.key as string);
      else sets[c.kind as KeyKind].delete(c.key as string);
    }
    this.range = this.range ? { ...this.range, toLedger: ledger } : { fromLedger: ledger, toLedger: ledger };
  }

  async keys(account: string) {
    const sets = this.byAccount.get(account);
    const keys = sets
      ? { trustlines: [...sets.trustline], liquidityPools: [...sets.liquidityPool], dataNames: [...sets.data], offerIds: [...sets.offer] }
      : { ...EMPTY_KEYS };
    return { ...keys, ...(this.range ? { asOfLedger: this.range.toLedger } : {}) };
  }

  async coverage() {
    return this.range;
  }
}

export interface MetaIndexOptions {
  readonly store?: KeyStore;
  /** First ledger to ingest; defaults to the oldest ledger RPC retains. */
  readonly startLedger?: number;
  /** Ledgers per getLedgers call (each carries ~700 KB of metadata on testnet). */
  readonly batch?: number;
  readonly networkPassphrase?: string;
}

export const META_INDEX_PROVIDER_NAME = "ledger-meta-index";

/** A provider over a ledger-metadata key index, with an explicit ingest step. */
export function ledgerMetaIndex(backend: Pick<RpcBackend, "getLedgers" | "getHealth">, options: MetaIndexOptions = {}) {
  const store = options.store ?? new MemoryKeyStore();
  const batch = Math.min(options.batch ?? 10, 200);
  let cursor: string | undefined;

  /** Ingest the next batch; returns the number of ledgers applied (0 when caught up). */
  async function ingestNext(): Promise<number> {
    if (!backend.getLedgers) {
      throw new Error("ledgerMetaIndex: the RPC backend has no getLedgers");
    }
    const coverage = await store.coverage();
    let startLedger: number | undefined;
    if (!cursor) {
      const health = await backend.getHealth();
      startLedger = coverage ? coverage.toLedger + 1 : (options.startLedger ?? health.oldestLedger);
      if (startLedger > health.latestLedger) return 0;
    }
    const page = await backend.getLedgers({ ...(cursor ? { cursor } : { startLedger: startLedger as number }), limit: batch });
    let applied = 0;
    for (const ledger of page.ledgers) {
      if (!ledger.metadataXdr) {
        throw new Error("ledgerMetaIndex: ledger " + ledger.sequence + " has no metadata");
      }
      const meta = xdr.LedgerCloseMeta.fromXDR(ledger.metadataXdr, "base64");
      await store.apply(ledger.sequence, extractKeyChanges(meta));
      applied++;
    }
    if (page.ledgers.length > 0) cursor = page.cursor;
    return applied;
  }

  const provider: AccountDataProvider & { ingestNext(): Promise<number>; store: KeyStore } = {
    name: META_INDEX_PROVIDER_NAME,
    ...(options.networkPassphrase ? { networkPassphrase: options.networkPassphrase } : {}),
    async keys(account: string) {
      return { ...(await store.keys(account)), providers: [META_INDEX_PROVIDER_NAME] };
    },
    ingestNext,
    store,
  };
  return provider;
}
