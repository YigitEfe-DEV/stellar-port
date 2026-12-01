import { Address, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import { formatStroops } from "./amount.js";
import { parseSep11Asset, type HorizonAsset } from "./asset.js";
import type { RpcEvent } from "./rpc.js";
import { operationToid } from "./toid.js";

/**
 * The response shapes of the Horizon endpoints that the bridge reproduces.
 *
 * A client that only uses the classic Horizon fields keeps working, which is the
 * whole point of the bridge: Horizon is being retired and Stellar RPC does not
 * speak the Horizon protocol.
 */

export interface HorizonBalance {
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly balance: string;
  readonly limit?: string;
  readonly buying_liabilities?: string;
  readonly selling_liabilities?: string;
  readonly is_authorized?: boolean;
  readonly is_authorized_to_maintain_liabilities?: boolean;
  readonly is_clawback_enabled?: boolean;
  readonly last_modified_ledger?: number;
  readonly sponsor?: string;
}

export interface HorizonAccount {
  readonly id: string;
  readonly account_id: string;
  readonly sequence: string;
  readonly balances: readonly HorizonBalance[];
  readonly data: Readonly<Record<string, string>>;
  readonly subentry_count: number;
  readonly last_modified_ledger: number;
  readonly last_modified_time: string;
  readonly num_signatures: number;
  readonly signers: ReadonlyArray<{ readonly key: string; readonly weight: number; readonly type: string }>;
  readonly flags: Readonly<Record<string, boolean>>;
  readonly liabilities?: ReadonlyArray<{ readonly type: string; readonly asset_type: string; readonly amount: string }>;
  readonly sponsor?: string;
  /**
   * Port extension, not in Horizon. `balances` is `incomplete` when the
   * account has subentries Port could not identify, so trustlines may be
   * missing from the list. `as_of_ledger` is the ledger every field was read at.
   */
  readonly port_completeness: {
    readonly balances: "complete" | "incomplete";
    readonly as_of_ledger: number;
  };
}

/** A payment, in the shape Horizon returns it. */
export interface HorizonPayment {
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
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly from: string;
  readonly to: string;
  readonly to_muxed?: string;
  readonly to_muxed_id?: string;
  readonly amount: string;
}

/** The type codes Horizon uses for the classic operations. */
export const HORIZON_OPERATION_TYPES: Readonly<Record<string, number>> = {
  create_account: 0,
  payment: 1,
  path_payment_strict_receive: 2,
  manage_sell_offer: 3,
  create_passive_sell_offer: 4,
  set_options: 5,
  change_trust: 6,
  allow_trust: 7,
  account_merge: 8,
  inflation: 9,
  manage_data: 10,
  bump_sequence: 11,
  manage_buy_offer: 12,
  path_payment_strict_send: 13,
  create_claimable_balance: 14,
  claim_claimable_balance: 15,
  begin_sponsoring_future_reserves: 16,
  end_sponsoring_future_reserves: 17,
  revoke_sponsorship: 18,
  clawback: 19,
  clawback_claimable_balance: 20,
  set_ledger_key: 21,
};

/** The CAP-67 asset event kinds. Only `transfer` can become a classic payment. */
export type AssetEventKind = "transfer" | "mint" | "burn" | "clawback" | "fee";

/** A CAP-67 asset event, decoded. Amounts are stroops (base units). */
export interface AssetEvent {
  readonly kind: AssetEventKind;
  readonly from?: string;
  readonly to?: string;
  readonly asset?: HorizonAsset;
  readonly amount: bigint;
  readonly toMuxedId?: bigint;
}

/** The symbol of a value, when it is a symbol. */
export function symbolOf(value: xdr.ScVal | undefined): string | undefined {
  if (!value || value.type !== "scvSymbol") {
    return undefined;
  }
  return value.value.toString();
}

/** The address of a value, when it is an address. */
export function addressOf(value: xdr.ScVal | undefined): string | undefined {
  if (!value || value.type !== "scvAddress") {
    return undefined;
  }
  return Address.fromScVal(value).toString();
}

/** The text of a string value. */
function stringOf(value: xdr.ScVal | undefined): string | undefined {
  if (!value || value.type !== "scvString") {
    return undefined;
  }
  return value.value.toString();
}

/** The entries of a map value, keyed by the symbol of the key. */
export function dataMap(value: xdr.ScVal | undefined): Record<string, xdr.ScVal> {
  const out: Record<string, xdr.ScVal> = {};
  if (!value || value.type !== "scvMap") {
    return out;
  }
  for (const entry of value.value ?? []) {
    const key = symbolOf(entry.key);
    if (key !== undefined) {
      out[key] = entry.val;
    }
  }
  return out;
}

/** An integer value as bigint, for the integer types CAP-67 uses. */
function integerOf(value: xdr.ScVal | undefined): bigint | undefined {
  if (!value) {
    return undefined;
  }
  switch (value.type) {
    case "scvI128":
    case "scvU128":
    case "scvI64":
    case "scvU64":
      return scValToBigInt(value);
    default:
      return undefined;
  }
}

/**
 * The amount of an asset event and the muxed id of the destination.
 *
 * CAP-67 data is a bare `i128` amount, or a map `{ amount, to_muxed_id }` when
 * the destination was muxed. Only a `u64` muxed id maps onto Horizon's
 * `to_muxed_id`; other id types (memo-like bytes or strings) are not reported.
 */
export function transferAmount(value: xdr.ScVal | undefined): { amount: bigint; toMuxedId?: bigint } | undefined {
  const bare = integerOf(value);
  if (bare !== undefined) {
    return { amount: bare };
  }
  if (!value || value.type !== "scvMap") {
    return undefined;
  }
  const map = dataMap(value);
  const amount = integerOf(map.amount);
  if (amount === undefined) {
    return undefined;
  }
  const muxed = map.to_muxed_id;
  return muxed?.type === "scvU64" ? { amount, toMuxedId: scValToBigInt(muxed) } : { amount };
}

/**
 * Decode a CAP-67 asset event. Topic layouts (protocol 23+):
 *
 *   transfer  [sym, from, to, sep11]
 *   mint      [sym, to, sep11]
 *   burn      [sym, from, sep11]
 *   clawback  [sym, from, sep11]
 *   fee       [sym, from]
 *
 * Returns undefined for anything that does not match exactly, including SEP-41
 * token events without a SEP-11 asset topic.
 */
export function decodeAssetEvent(event: RpcEvent): AssetEvent | undefined {
  if (event.type !== "contract") {
    return undefined;
  }
  const topic = event.topic ?? [];
  const kind = symbolOf(topic[0]);
  const parsed = transferAmount(event.value);
  if (parsed === undefined) {
    return undefined;
  }
  const asset = (i: number) => {
    const text = stringOf(topic[i]);
    return text === undefined ? undefined : parseSep11Asset(text);
  };

  switch (kind) {
    case "transfer": {
      const from = addressOf(topic[1]);
      const to = addressOf(topic[2]);
      const a = asset(3);
      if (topic.length !== 4 || !from || !to || !a) return undefined;
      return { kind, from, to, asset: a, ...parsed };
    }
    case "mint": {
      const to = addressOf(topic[1]);
      const a = asset(2);
      if (topic.length !== 3 || !to || !a) return undefined;
      return { kind, to, asset: a, ...parsed };
    }
    case "burn":
    case "clawback": {
      const from = addressOf(topic[1]);
      const a = asset(2);
      if (topic.length !== 3 || !from || !a) return undefined;
      return { kind, from, asset: a, ...parsed };
    }
    case "fee": {
      const from = addressOf(topic[1]);
      if (topic.length !== 2 || !from) return undefined;
      return { kind, from, amount: parsed.amount };
    }
    default:
      return undefined;
  }
}

/**
 * What Port knows about the classic operation an event belongs to, read from
 * the transaction envelope. Without it an event cannot be classified: a
 * `transfer` is emitted by a `payment`, but also by `create_account`, path
 * payments, merges and contract calls, which Horizon reports differently.
 */
export interface OperationContext {
  readonly type: string;
  readonly sourceAccount: string;
  readonly sourceAccountMuxed?: string;
  readonly sourceAccountMuxedId?: string;
  readonly destination?: string;
  readonly destinationMuxed?: string;
  readonly destinationMuxedId?: string;
  /** The operation amount in stroops, when the operation carries one. */
  readonly amount?: bigint;
  readonly transactionSuccessful: boolean;
}

/**
 * Turn a CAP-67 event into the Horizon `payment` record, given the operation
 * it belongs to.
 *
 * Only a `transfer` event of a classic `payment` operation becomes a payment,
 * and only when the event agrees with the operation on destination and amount.
 * Everything else returns undefined; the caller counts it (ADR-002 §5).
 */
export function paymentFromEvent(event: RpcEvent, operation: OperationContext | undefined): HorizonPayment | undefined {
  if (!operation || operation.type !== "payment") {
    return undefined;
  }
  const decoded = decodeAssetEvent(event);
  if (!decoded || decoded.kind !== "transfer" || !decoded.from || !decoded.to || !decoded.asset) {
    return undefined;
  }
  if (operation.destination !== undefined && operation.destination !== decoded.to) {
    return undefined;
  }
  if (operation.amount !== undefined && operation.amount !== decoded.amount) {
    return undefined;
  }
  if (!event.txHash) {
    return undefined;
  }

  const id = operationToid(event);
  return {
    id,
    paging_token: id,
    transaction_successful: operation.transactionSuccessful,
    source_account: operation.sourceAccount,
    ...(operation.sourceAccountMuxed !== undefined
      ? { source_account_muxed: operation.sourceAccountMuxed, source_account_muxed_id: operation.sourceAccountMuxedId! }
      : {}),
    type: "payment",
    type_i: HORIZON_OPERATION_TYPES.payment as number,
    created_at: event.ledgerClosedAt,
    transaction_hash: event.txHash,
    asset_type: decoded.asset.asset_type,
    ...(decoded.asset.asset_code !== undefined ? { asset_code: decoded.asset.asset_code } : {}),
    ...(decoded.asset.asset_issuer !== undefined ? { asset_issuer: decoded.asset.asset_issuer } : {}),
    from: decoded.from,
    to: decoded.to,
    ...(operation.destinationMuxed !== undefined
      ? { to_muxed: operation.destinationMuxed, to_muxed_id: operation.destinationMuxedId! }
      : {}),
    amount: formatStroops(decoded.amount),
  };
}
