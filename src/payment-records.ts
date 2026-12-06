import { Address, Asset, StrKey, xdr } from "@stellar/stellar-sdk";
import { formatStroops } from "./amount.js";
import { parseSep11Asset, sep11Of, type HorizonAsset } from "./asset.js";
import { HORIZON_OPERATION_TYPES, addressOf, stringOf, symbolOf } from "./horizon.js";
import { mapLimit, sweepJobs } from "./payments.js";
import type { EventFilter, RpcBackend, RpcEvent, RpcTransaction } from "./rpc.js";
import { operationToid } from "./toid.js";
import { muxedAccount } from "./transactions.js";

/**
 * Horizon `/payments` records for every payment-like operation (W06).
 *
 * Horizon lists an operation in `/payments` when `IsPayment()` holds
 * (stellar-horizon `internal/ingest/processors/operations_processor.go`):
 * `create_account`, `payment`, `path_payment_strict_receive`,
 * `path_payment_strict_send`, `account_merge`, and `invoke_host_function`
 * when the transaction emitted at least one Stellar Asset Contract
 * `transfer`, `mint`, `clawback` or `burn` event.
 *
 * CAP-67 asset events only locate the operation. The record itself is built
 * the way Horizon builds it, from the envelope, the result and the
 * transaction meta (`Details()` in the same file); never from a guess. An
 * operation Port cannot render is reported as `unsupported`, never dropped.
 */

/** Fields every operation record shares (`protocols/horizon/operations` `Base`). */
export interface PaymentRecordBase {
  readonly id: string;
  readonly paging_token: string;
  readonly transaction_successful: boolean;
  readonly source_account: string;
  readonly source_account_muxed?: string;
  readonly source_account_muxed_id?: string;
  readonly type: string;
  readonly type_i: number;
  readonly created_at: string;
  readonly transaction_hash: string;
  readonly sponsor?: string;
}

/** `payment` and the payment part of the path payments. */
export interface PaymentOperationRecord extends PaymentRecordBase {
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly from: string;
  readonly from_muxed?: string;
  readonly from_muxed_id?: string;
  readonly to: string;
  readonly to_muxed?: string;
  readonly to_muxed_id?: string;
  readonly amount: string;
}

export interface PathPaymentStrictReceiveRecord extends PaymentOperationRecord {
  readonly path: readonly HorizonAsset[];
  readonly source_amount: string;
  readonly source_max: string;
  readonly source_asset_type: string;
  readonly source_asset_code?: string;
  readonly source_asset_issuer?: string;
}

export interface PathPaymentStrictSendRecord extends PaymentOperationRecord {
  readonly path: readonly HorizonAsset[];
  readonly source_amount: string;
  readonly destination_min: string;
  readonly source_asset_type: string;
  readonly source_asset_code?: string;
  readonly source_asset_issuer?: string;
}

export interface CreateAccountRecord extends PaymentRecordBase {
  readonly starting_balance: string;
  readonly funder: string;
  readonly funder_muxed?: string;
  readonly funder_muxed_id?: string;
  readonly account: string;
}

export interface AccountMergeRecord extends PaymentRecordBase {
  readonly account: string;
  readonly account_muxed?: string;
  readonly account_muxed_id?: string;
  readonly into: string;
  readonly into_muxed?: string;
  readonly into_muxed_id?: string;
}

/** One SAC balance change (`AssetContractBalanceChange`). */
export interface AssetBalanceChange {
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly type: "transfer" | "mint" | "burn" | "clawback";
  readonly from?: string;
  readonly to?: string;
  readonly amount: string;
  readonly destination_muxed_id?: string;
}

export interface InvokeHostFunctionRecord extends PaymentRecordBase {
  readonly function: string;
  readonly parameters: ReadonlyArray<{ readonly value: string; readonly type: string }>;
  readonly address: string;
  readonly salt: string;
  readonly asset_balance_changes: readonly AssetBalanceChange[];
}

export type HorizonPaymentRecord =
  | PaymentOperationRecord
  | PathPaymentStrictReceiveRecord
  | PathPaymentStrictSendRecord
  | CreateAccountRecord
  | AccountMergeRecord
  | InvokeHostFunctionRecord;

/** Why an event did not become a record. Counted, never guessed (ADR-002 §5). */
export type RecordSkipReason =
  | "not_asset_event"
  | "fee"
  | "not_payment_operation"
  | "not_participant"
  | "transaction_unavailable"
  | "unsupported_operation";

export interface RecordResolveResult {
  readonly records: HorizonPaymentRecord[];
  readonly skipped: Readonly<Record<RecordSkipReason, number>>;
  /** Payment-like operations Port cannot render; a page holding one must fail. */
  readonly unsupported: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

const ASSET_EVENT_KINDS = ["transfer", "mint", "burn", "clawback"] as const;
type AssetEventKind = (typeof ASSET_EVENT_KINDS)[number];
const isAssetEventKind = (s: string | undefined): s is AssetEventKind =>
  s !== undefined && (ASSET_EVENT_KINDS as readonly string[]).includes(s);

const topicOf = (name: string) => xdr.ScVal.scvSymbol(name).toXDR("base64");

/**
 * getEvents filters for the payment feed: every CAP-67 asset event, or, with
 * an account, the asset events that name it (five topic patterns, the RPC
 * maximum per filter: go-stellar-sdk `protocols/rpc` `MaxTopicsLimit`).
 *
 * An account that appears only as the issuer of a minted or burned asset is
 * not in the topics (CAP-67 `mint`/`burn` carry one address): such operations
 * are not found for the issuer (docs/inventory.md, D19).
 */
export function paymentFilters(account?: string): EventFilter[] {
  if (account === undefined) {
    return [{ type: "contract", topics: ASSET_EVENT_KINDS.map((kind) => [topicOf(kind), "**"]) }];
  }
  const address = xdr.ScVal.scvAddress(
    xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(account))),
  ).toXDR("base64");
  return [
    {
      type: "contract",
      topics: [
        [topicOf("transfer"), address, "*", "*"],
        [topicOf("transfer"), "*", address, "*"],
        [topicOf("mint"), address, "*"],
        [topicOf("burn"), address, "*"],
        [topicOf("clawback"), address, "*"],
      ],
    },
  ];
}

/** The SAC contract id of an asset on a network, cached. */
const sacIds = new Map<string, string>();
function sacContractId(asset: HorizonAsset, passphrase: string): string {
  const key = passphrase + "\n" + sep11Of(asset);
  let id = sacIds.get(key);
  if (id === undefined) {
    const a = asset.asset_type === "native" ? Asset.native() : new Asset(asset.asset_code as string, asset.asset_issuer);
    id = a.contractId(passphrase);
    sacIds.set(key, id);
  }
  return id;
}

/** The `C...` id of an event's contract, as the SDK (Contract) or raw JSON (string) gives it. */
function eventContractId(contractId: unknown): string | undefined {
  if (typeof contractId === "string") return contractId;
  if (contractId && typeof (contractId as { contractId?: unknown }).contractId === "function") {
    return (contractId as { contractId(): string }).contractId();
  }
  return undefined;
}

/**
 * Whether an RPC event can locate a payment-like operation: a CAP-67 asset
 * event (`transfer`/`mint`/`burn`/`clawback`) whose last topic is a SEP-11
 * asset and whose contract is that asset's SAC. Anything else is not a
 * Stellar Asset Contract event (Horizon `contractevents` rules).
 */
function locatesPayment(event: RpcEvent, passphrase: string): "candidate" | "fee" | "no" {
  if (event.type !== "contract") return "no";
  const topic = event.topic ?? [];
  const kind = symbolOf(topic[0]);
  if (kind === "fee") return "fee";
  if (!isAssetEventKind(kind) || topic.length < 3) return "no";
  const text = stringOf(topic[topic.length - 1]);
  const asset = text === undefined ? undefined : parseSep11Asset(text);
  if (!asset) return "no";
  return eventContractId(event.contractId) === sacContractId(asset, passphrase) ? "candidate" : "no";
}

type ParseOutcome<T> = { ok: T } | { none: true } | { unsupported: string };

/**
 * A Stellar Asset Contract event from transaction meta V4, as Horizon reads it
 * (stellar-horizon `internal/ingest/contractevents/events.go`,
 * `parseSacEventFromTxMetaV4`): contract event, SAC of the SEP-11 asset in the
 * last topic, `transfer` with 4 topics, `mint`/`burn`/`clawback` with 3, data
 * an `i128` or a map of exactly `amount: i128` and `to_muxed_id: u64`.
 * Anything else is not a SAC event (Horizon skips it too).
 */
export function sacBalanceChange(event: xdr.ContractEvent, passphrase: string): ParseOutcome<AssetBalanceChange> {
  const none = { none: true } as const;
  const e = event as unknown as {
    type: { name: string };
    contractId: { value: Uint8Array } | null;
    body: { type: string; v0?: { topics: xdr.ScVal[]; data: xdr.ScVal } };
  };
  if (e.type.name !== "contract" || !e.contractId || e.body.type !== "v0" || !e.body.v0) return none;
  const { topics, data } = e.body.v0;
  if (topics.length < 3) return none;
  const kind = symbolOf(topics[0]);
  if (!isAssetEventKind(kind)) return none;
  const text = stringOf(topics[topics.length - 1]);
  const asset = text ? parseSep11Asset(text) : undefined;
  if (!asset) return none;
  if (StrKey.encodeContract(Buffer.from(e.contractId.value)) !== sacContractId(asset, passphrase)) return none;

  let amount: bigint | undefined;
  let muxedId: string | undefined;
  const d = data as unknown as { type: string; i128?: { hi: bigint; lo: bigint }; map?: Array<{ key: xdr.ScVal; val: xdr.ScVal }> };
  if (d.type === "scvI128" && d.i128) {
    amount = i128(d.i128);
  } else if (d.type === "scvMap" && d.map) {
    if (d.map.length !== 2) return none;
    for (const entry of d.map) {
      const key = symbolOf(entry.key);
      const val = entry.val as unknown as { type: string; i128?: { hi: bigint; lo: bigint }; u64?: bigint };
      if (key === "amount") {
        if (val.type !== "scvI128" || !val.i128) return none;
        amount = i128(val.i128);
      } else if (key === "to_muxed_id") {
        if (val.type !== "scvU64" || val.u64 === undefined) return none;
        muxedId = BigInt.asUintN(64, val.u64).toString();
      }
    }
    if (amount === undefined || muxedId === undefined) return none;
  } else {
    return none;
  }

  const address = (v: xdr.ScVal | undefined): string | undefined => {
    try {
      return addressOf(v);
    } catch {
      return undefined;
    }
  };
  let from: string | undefined;
  let to: string | undefined;
  if (kind === "transfer") {
    if (topics.length !== 4) return none;
    from = address(topics[1]);
    to = address(topics[2]);
    if (!from || !to) return { unsupported: "unreadable address in a SAC transfer event" };
  } else {
    if (topics.length !== 3) return none;
    const who = address(topics[1]);
    if (!who) return { unsupported: "unreadable address in a SAC " + kind + " event" };
    if (kind === "mint") to = who;
    else from = who;
  }
  return {
    ok: {
      ...assetFields(asset),
      type: kind,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      amount: formatStroops(amount),
      ...(muxedId !== undefined ? { destination_muxed_id: muxedId } : {}),
    } as unknown as AssetBalanceChange,
  };
}

/** Int128Parts to bigint, two's complement as XDR defines it. */
function i128(parts: { hi: bigint; lo: bigint }): bigint {
  return (BigInt.asIntN(64, parts.hi) << 64n) | BigInt.asUintN(64, parts.lo);
}

function assetFields(asset: HorizonAsset, prefix = ""): Record<string, string> {
  return {
    [prefix + "asset_type"]: asset.asset_type,
    ...(asset.asset_code !== undefined ? { [prefix + "asset_code"]: asset.asset_code } : {}),
    ...(asset.asset_issuer !== undefined ? { [prefix + "asset_issuer"]: asset.asset_issuer } : {}),
  };
}

type XdrAsset = {
  type: string;
  alphaNum4?: { assetCode: { value: Uint8Array }; issuer: { ed25519: { value: Uint8Array } } };
  alphaNum12?: { assetCode: { value: Uint8Array }; issuer: { ed25519: { value: Uint8Array } } };
};

/** An XDR Asset in Horizon's layout (`xdr.Asset.Extract`: code without trailing NULs). */
function horizonAsset(asset: XdrAsset): HorizonAsset {
  if (asset.type === "assetTypeNative") return { asset_type: "native" };
  const credit = asset.type === "assetTypeCreditAlphanum4" ? asset.alphaNum4 : asset.type === "assetTypeCreditAlphanum12" ? asset.alphaNum12 : undefined;
  if (!credit) throw new Error("unknown asset type " + asset.type);
  return {
    asset_type: asset.type === "assetTypeCreditAlphanum4" ? "credit_alphanum4" : "credit_alphanum12",
    asset_code: Buffer.from(credit.assetCode.value).toString("latin1").replace(/\0+$/, ""),
    asset_issuer: StrKey.encodeEd25519PublicKey(Buffer.from(credit.issuer.ed25519.value)),
  };
}

/** `HostFunctionType.String()` of the Go XDR (go-stellar-sdk `xdr/xdr_generated.go`, `hostFunctionTypeMap`). */
const HOST_FUNCTION_NAMES: Readonly<Record<string, string>> = {
  hostFunctionTypeInvokeContract: "HostFunctionTypeHostFunctionTypeInvokeContract",
  hostFunctionTypeCreateContract: "HostFunctionTypeHostFunctionTypeCreateContract",
  hostFunctionTypeUploadContractWasm: "HostFunctionTypeHostFunctionTypeUploadContractWasm",
  hostFunctionTypeCreateContractV2: "HostFunctionTypeHostFunctionTypeCreateContractV2",
};

/**
 * `ScVal.ArmForSwitch` names, which Horizon writes as a parameter's `type`
 * (go-stellar-sdk `xdr/xdr_generated.go`; `extractFunctionArgs` in
 * operations_processor.go).
 */
const SCVAL_ARM_NAMES: Readonly<Record<string, string>> = {
  scvBool: "B",
  scvVoid: "",
  scvError: "Error",
  scvU32: "U32",
  scvI32: "I32",
  scvU64: "U64",
  scvI64: "I64",
  scvTimepoint: "Timepoint",
  scvDuration: "Duration",
  scvU128: "U128",
  scvI128: "I128",
  scvU256: "U256",
  scvI256: "I256",
  scvBytes: "Bytes",
  scvString: "Str",
  scvSymbol: "Sym",
  scvVec: "Vec",
  scvMap: "Map",
  scvAddress: "Address",
  scvContractInstance: "Instance",
  scvLedgerKeyContractInstance: "",
  scvLedgerKeyNonce: "NonceKey",
};

function parameter(value: xdr.ScVal): { value: string; type: string } {
  const type = SCVAL_ARM_NAMES[(value as unknown as { type: string }).type];
  if (type === undefined) throw new Unsupported("parameter of type " + (value as unknown as { type: string }).type);
  return { value: value.toXDR("base64"), type };
}

class Unsupported extends Error {}

type Muxed = Parameters<typeof muxedAccount>[0];

/** `addAccountAndMuxedAccountDetails`: `<prefix>`, `<prefix>_muxed`, `<prefix>_muxed_id`. */
function accountFields(prefix: string, m: Muxed): Record<string, string> {
  const a = muxedAccount(m);
  return {
    [prefix]: a.account,
    ...(a.muxed !== undefined ? { [prefix + "_muxed"]: a.muxed, [prefix + "_muxed_id"]: a.muxedId as string } : {}),
  };
}

interface TxView {
  readonly successful: boolean;
  readonly source: Muxed;
  readonly operations: ReadonlyArray<{ sourceAccount: Muxed | null; body: { type: string } & Record<string, unknown> }>;
  /** The operation results, when the transaction has them. */
  readonly results: ReadonlyArray<{ type: string; tr?: Record<string, unknown> }> | undefined;
  readonly metaXdr: string | undefined;
  meta?: { type: string } & Record<string, unknown>;
}

function rawString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof (value as { toXDR?: unknown }).toXDR === "function") {
    return (value as { toXDR(format: "base64"): string }).toXDR("base64");
  }
  return undefined;
}

function viewOf(tx: RpcTransaction): TxView | undefined {
  const envelopeXdr = rawString(tx.envelopeXdr);
  if (tx.status === "NOT_FOUND" || envelopeXdr === undefined) return undefined;
  const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64") as unknown as {
    type: string;
    v0?: { tx: { sourceAccountEd25519: { value: Uint8Array }; operations: TxView["operations"] } };
    v1?: { tx: { sourceAccount: Muxed; operations: TxView["operations"] } };
    feeBump?: { tx: { innerTx: { v1: { tx: { sourceAccount: Muxed; operations: TxView["operations"] } } } } };
  };
  let source: Muxed;
  let operations: TxView["operations"];
  if (envelope.v1) {
    ({ sourceAccount: source, operations } = envelope.v1.tx);
  } else if (envelope.feeBump) {
    ({ sourceAccount: source, operations } = envelope.feeBump.tx.innerTx.v1.tx);
  } else if (envelope.v0) {
    source = { type: "keyTypeEd25519", ed25519: envelope.v0.tx.sourceAccountEd25519 } as Muxed;
    operations = envelope.v0.tx.operations;
  } else {
    throw new Error("unknown envelope type " + envelope.type);
  }
  let results: TxView["results"];
  const resultXdr = rawString(tx.resultXdr);
  if (resultXdr !== undefined) {
    const result = xdr.TransactionResult.fromXDR(resultXdr, "base64") as unknown as {
      result: { type: string; results?: TxView["results"]; innerResultPair?: { result: { result: { results?: TxView["results"] } } } };
    };
    results = result.result.results ?? result.result.innerResultPair?.result.result.results;
  }
  return {
    successful: tx.status === "SUCCESS",
    source,
    operations,
    results,
    metaXdr: rawString((tx as { resultMetaXdr?: unknown }).resultMetaXdr),
  };
}

/** The operation meta (changes, events) of operation `index`, decoded once per transaction. */
function operationMeta(view: TxView, index: number): { changes: unknown[]; events?: xdr.ContractEvent[]; version: string } {
  if (view.metaXdr === undefined) throw new Unsupported("transaction meta not returned by RPC");
  if (!view.meta) {
    view.meta = xdr.TransactionMeta.fromXDR(view.metaXdr, "base64") as unknown as TxView["meta"];
  }
  const meta = view.meta as { type: string } & Record<string, { operations?: Array<{ changes: unknown[]; events?: xdr.ContractEvent[] }> }>;
  const body = meta[meta.type];
  const op = body?.operations?.[index];
  if (!op) throw new Unsupported("operation meta missing");
  return { changes: op.changes, ...(op.events ? { events: op.events } : {}), version: meta.type };
}

/** `getSponsor()`: the sponsor of an entry the operation created, if any. */
function sponsorOf(view: TxView, index: number): string | undefined {
  for (const change of operationMeta(view, index).changes) {
    const c = change as { type: string; created?: { ext: { type: string; v1?: { sponsoringId: { ed25519: { value: Uint8Array } } | null } } } };
    if (c.type !== "ledgerEntryCreated" || !c.created) continue;
    const sponsor = c.created.ext.type === "v1" ? c.created.ext.v1?.sponsoringId : null;
    if (sponsor) return StrKey.encodeEd25519PublicKey(Buffer.from(sponsor.ed25519.value));
  }
  return undefined;
}

type Context = { readonly id: string; readonly createdAt: string; readonly hash: string };

/**
 * The Horizon record of operation `index`, or why there is none.
 * `participants` are the accounts of an account feed (Horizon `Participants()`);
 * an operation none of them takes part in is not in their feed.
 */
function recordOf(
  view: TxView,
  index: number,
  ctx: Context,
  passphrase: string,
  participants: readonly string[] | undefined,
): ParseOutcome<HorizonPaymentRecord> | { skip: RecordSkipReason } {
  const op = view.operations[index];
  if (!op) return { skip: "not_payment_operation" };
  const sourceMuxed = op.sourceAccount ?? view.source;
  const source = muxedAccount(sourceMuxed);
  const body = op.body as Record<string, unknown> & { type: string };
  const tr = view.results?.[index]?.tr;
  const typeName = HORIZON_TYPE_OF[body.type];
  if (typeName === undefined) return { skip: "not_payment_operation" };

  const base = (sponsor?: string) => ({
    id: ctx.id,
    paging_token: ctx.id,
    transaction_successful: view.successful,
    ...accountFields("source_account", sourceMuxed),
    type: typeName,
    type_i: HORIZON_OPERATION_TYPES[typeName] as number,
    created_at: ctx.createdAt,
    transaction_hash: ctx.hash,
    ...(sponsor !== undefined ? { sponsor } : {}),
  });
  const participates = (...accounts: Array<string | undefined>) =>
    participants === undefined || accounts.some((account) => account !== undefined && participants.includes(account));

  switch (body.type) {
    case "createAccount": {
      const o = body.createAccountOp as { destination: { ed25519: { value: Uint8Array } }; startingBalance: bigint };
      const account = StrKey.encodeEd25519PublicKey(Buffer.from(o.destination.ed25519.value));
      if (!participates(source.account, account)) return { skip: "not_participant" };
      return {
        ok: {
          ...base(sponsorOf(view, index)),
          starting_balance: formatStroops(o.startingBalance),
          ...accountFields("funder", sourceMuxed),
          account,
        } as unknown as CreateAccountRecord,
      };
    }
    case "payment": {
      const o = body.paymentOp as { destination: Muxed; asset: XdrAsset; amount: bigint };
      if (!participates(source.account, muxedAccount(o.destination).account)) return { skip: "not_participant" };
      return {
        ok: {
          ...base(),
          ...assetFields(horizonAsset(o.asset)),
          ...accountFields("from", sourceMuxed),
          ...accountFields("to", o.destination),
          amount: formatStroops(o.amount),
        } as unknown as PaymentOperationRecord,
      };
    }
    case "pathPaymentStrictReceive": {
      const o = body.pathPaymentStrictReceiveOp as {
        sendAsset: XdrAsset;
        sendMax: bigint;
        destination: Muxed;
        destAsset: XdrAsset;
        destAmount: bigint;
        path: XdrAsset[];
      };
      if (!participates(source.account, muxedAccount(o.destination).account)) return { skip: "not_participant" };
      let sourceAmount = 0n;
      if (view.successful) {
        const r = (tr as { pathPaymentStrictReceiveResult?: { type: string; success?: StrictReceiveSuccess } } | undefined)
          ?.pathPaymentStrictReceiveResult;
        if (!r?.success) return { unsupported: "path payment result missing" };
        sourceAmount = sendAmount(r.success);
      }
      return {
        ok: {
          ...base(),
          ...assetFields(horizonAsset(o.destAsset)),
          ...accountFields("from", sourceMuxed),
          ...accountFields("to", o.destination),
          amount: formatStroops(o.destAmount),
          path: o.path.map(horizonAsset),
          source_amount: formatStroops(sourceAmount),
          source_max: formatStroops(o.sendMax),
          ...assetFields(horizonAsset(o.sendAsset), "source_"),
        } as unknown as PathPaymentStrictReceiveRecord,
      };
    }
    case "pathPaymentStrictSend": {
      const o = body.pathPaymentStrictSendOp as {
        sendAsset: XdrAsset;
        sendAmount: bigint;
        destination: Muxed;
        destAsset: XdrAsset;
        destMin: bigint;
        path: XdrAsset[];
      };
      if (!participates(source.account, muxedAccount(o.destination).account)) return { skip: "not_participant" };
      let amount = 0n;
      if (view.successful) {
        const r = (tr as { pathPaymentStrictSendResult?: { type: string; success?: { last: { amount: bigint } } } } | undefined)
          ?.pathPaymentStrictSendResult;
        if (!r?.success) return { unsupported: "path payment result missing" };
        amount = r.success.last.amount; // `DestAmount()`
      }
      return {
        ok: {
          ...base(),
          ...assetFields(horizonAsset(o.destAsset)),
          ...accountFields("from", sourceMuxed),
          ...accountFields("to", o.destination),
          amount: formatStroops(amount),
          path: o.path.map(horizonAsset),
          source_amount: formatStroops(o.sendAmount),
          destination_min: formatStroops(o.destMin),
          ...assetFields(horizonAsset(o.sendAsset), "source_"),
        } as unknown as PathPaymentStrictSendRecord,
      };
    }
    case "accountMerge": {
      const destination = body.destination as Muxed;
      if (!participates(source.account, muxedAccount(destination).account)) return { skip: "not_participant" };
      return {
        ok: { ...base(), ...accountFields("account", sourceMuxed), ...accountFields("into", destination) } as unknown as AccountMergeRecord,
      };
    }
    case "invokeHostFunction": {
      // IsPayment(): at least one SAC transfer/mint/clawback/burn event of the
      // operation; a failed transaction has none.
      const { events, version } = operationMeta(view, index);
      if (version !== "v4") {
        return { unsupported: "SAC events in transaction meta " + version };
      }
      const changes: AssetBalanceChange[] = [];
      for (const event of events ?? []) {
        const parsed = sacBalanceChange(event, passphrase);
        if ("unsupported" in parsed) return parsed;
        if ("ok" in parsed) changes.push(parsed.ok);
      }
      if (changes.length === 0) return { skip: "not_payment_operation" };
      if (
        participants !== undefined &&
        !participants.includes(source.account) &&
        !changes.some((c) => (c.from !== undefined && participants.includes(c.from)) || (c.to !== undefined && participants.includes(c.to)))
      ) {
        return { skip: "not_participant" };
      }
      const fn = (body.invokeHostFunctionOp as { hostFunction: { type: string; invokeContract?: InvokeContractArgs } }).hostFunction;
      if (fn.type !== "hostFunctionTypeInvokeContract" || !fn.invokeContract) {
        // CreateContract(V2) records carry `address`/`salt` whose Horizon
        // encoding has no fixture yet: reported, never guessed.
        return { unsupported: "host function " + fn.type };
      }
      const args = fn.invokeContract;
      return {
        ok: {
          ...base(),
          function: HOST_FUNCTION_NAMES[fn.type] as string,
          parameters: [
            parameter(Address.fromScAddress(args.contractAddress).toScVal()),
            parameter(xdr.ScVal.scvSymbol(Buffer.from(args.functionName.bytes))),
            ...args.args.map(parameter),
          ],
          address: "",
          salt: "",
          asset_balance_changes: changes,
        } as unknown as InvokeHostFunctionRecord,
      };
    }
    default:
      return { skip: "not_payment_operation" };
  }
}

type InvokeContractArgs = { contractAddress: xdr.ScAddress; functionName: { bytes: Uint8Array }; args: xdr.ScVal[] };
type ClaimAtom = { type: string } & Record<string, { assetBought: XdrAsset; amountBought: bigint } | string>;
type StrictReceiveSuccess = { offers: ClaimAtom[]; last: { amount: bigint } };

/** `PathPaymentStrictReceiveResult.SendAmount()` (go-stellar-sdk `xdr/path_payment_result.go`). */
function sendAmount(success: StrictReceiveSuccess): bigint {
  if (success.offers.length === 0) return success.last.amount;
  const atom = (o: ClaimAtom) => {
    const arm = o.type === "claimAtomTypeV0" ? "v0" : o.type === "claimAtomTypeOrderBook" ? "orderBook" : o.type === "claimAtomTypeLiquidityPool" ? "liquidityPool" : undefined;
    const value = arm ? o[arm] : undefined;
    if (!value || typeof value === "string") throw new Unsupported("claim atom " + o.type);
    return value;
  };
  const first = sep11Of(horizonAsset(atom(success.offers[0] as ClaimAtom).assetBought));
  let total = 0n;
  for (const offer of success.offers) {
    const a = atom(offer);
    if (sep11Of(horizonAsset(a.assetBought)) !== first) break;
    total += a.amountBought;
  }
  return total;
}

/** XDR operation type to Horizon `type`, for the payment-like operations. */
const HORIZON_TYPE_OF: Readonly<Record<string, string>> = {
  createAccount: "create_account",
  payment: "payment",
  pathPaymentStrictReceive: "path_payment_strict_receive",
  pathPaymentStrictSend: "path_payment_strict_send",
  accountMerge: "account_merge",
  invokeHostFunction: "invoke_host_function",
};

/**
 * Resolve the payment-like operations located by a list of events, in event
 * (= operation) order, one record per operation.
 */
export async function resolvePaymentRecords(
  backend: Pick<RpcBackend, "getTransaction"> & Partial<Pick<RpcBackend, "getTransactions">>,
  events: ReadonlyArray<RpcEvent>,
  options: {
    networkPassphrase: string;
    /**
     * The accounts of an account feed: operations none of them take part in
     * are skipped (Horizon `Participants()`). Absent: the global feed.
     */
    participants?: readonly string[];
    transactions?: Map<string, Promise<TxView | undefined>>;
    concurrency?: number;
    batch?: boolean;
  },
): Promise<RecordResolveResult> {
  const passphrase = options.networkPassphrase;
  const cache = options.transactions ?? new Map<string, Promise<TxView | undefined>>();
  const skipped: Record<RecordSkipReason, number> = {
    not_asset_event: 0,
    fee: 0,
    not_payment_operation: 0,
    not_participant: 0,
    transaction_unavailable: 0,
    unsupported_operation: 0,
  };
  const unsupported: Array<{ id: string; reason: string }> = [];

  // One group per operation; its first event gives id and close time.
  const groups = new Map<string, RpcEvent>();
  for (const event of events) {
    const kind = locatesPayment(event, passphrase);
    if (kind === "fee") skipped.fee++;
    else if (kind === "no" || event.txHash === undefined) skipped.not_asset_event++;
    else {
      const key = event.txHash + ":" + event.operationIndex;
      if (!groups.has(key)) groups.set(key, event);
    }
  }

  const parse = (tx: RpcTransaction): TxView | undefined => {
    try {
      return viewOf(tx);
    } catch {
      return undefined;
    }
  };
  const fetch = (hash: string) => {
    let view = cache.get(hash);
    if (!view) {
      view = backend.getTransaction(hash).then(parse).catch(() => undefined);
      cache.set(hash, view);
    }
    return view;
  };
  const needed = new Map<string, { hash: string; ledger: number; order: number }>();
  for (const event of groups.values()) {
    const hash = event.txHash as string;
    if (!cache.has(hash)) needed.set(hash, { hash, ledger: event.ledger, order: event.transactionIndex });
  }
  const concurrency = options.concurrency ?? 8;
  if (backend.getTransactions && options.batch !== false) {
    const sweep = backend.getTransactions.bind(backend);
    await mapLimit(sweepJobs([...needed.values()]), concurrency, async (job) => {
      try {
        const page = await sweep({ cursor: job.cursor, limit: job.limit });
        for (const tx of page.transactions) {
          if (!cache.has(tx.txHash)) cache.set(tx.txHash, Promise.resolve(parse(tx)));
        }
      } catch {
        // The hashes of a failed sweep are fetched one by one below.
      }
    });
  }
  await mapLimit([...needed.keys()], concurrency, fetch);

  const records: HorizonPaymentRecord[] = [];
  for (const event of groups.values()) {
    const view = await fetch(event.txHash as string);
    const id = operationToid(event);
    if (!view) {
      skipped.transaction_unavailable++;
      continue;
    }
    let outcome: ReturnType<typeof recordOf>;
    try {
      outcome = recordOf(
        view,
        event.operationIndex,
        { id, createdAt: event.ledgerClosedAt, hash: event.txHash as string },
        passphrase,
        options.participants,
      );
    } catch (error) {
      outcome = { unsupported: error instanceof Error ? error.message : String(error) };
    }
    if ("ok" in outcome) records.push(outcome.ok);
    else if ("skip" in outcome) skipped[outcome.skip]++;
    else if ("unsupported" in outcome) {
      skipped.unsupported_operation++;
      unsupported.push({ id, reason: outcome.unsupported });
    } else skipped.not_payment_operation++;
  }
  return { records, skipped, unsupported };
}

export type { TxView as ResolvedTransaction };
