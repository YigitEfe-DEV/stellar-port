import { Address, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import type { RpcEvent } from "./rpc.js";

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
}

/** A payment, in the shape Horizon returns it. */
export interface HorizonPayment {
  readonly id: string;
  readonly paging_token: string;
  readonly type: string;
  readonly type_i: number;
  readonly transaction_hash: string;
  readonly from: string;
  readonly to: string;
  readonly amount: string;
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly created_at: string;
  readonly ledger: number;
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

/** The event names that carry an asset movement. */
export const ASSET_EVENT_NAMES: readonly string[] = ["payment", "transfer", "mint", "burn", "clawback"];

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

/** The asset described by the data map of an asset event. */
export function assetOf(value: xdr.ScVal | undefined): HorizonBalance | undefined {
  if (!value || value.type !== "scvMap") {
    return undefined;
  }

  let assetType = "native";
  let assetCode: string | undefined;
  let assetIssuer: string | undefined;

  for (const entry of value.value ?? []) {
    const key = symbolOf(entry.key);
    const text = entry.val.type === "scvString" ? entry.val.value.toString() : undefined;
    if (key === "asset_type" && text !== undefined) {
      assetType = text;
    } else if (key === "asset_code" && text !== undefined) {
      assetCode = text;
    } else if (key === "asset_issuer" && text !== undefined) {
      assetIssuer = text;
    }
  }

  return {
    asset_type: assetType,
    ...(assetCode !== undefined ? { asset_code: assetCode } : {}),
    ...(assetIssuer !== undefined ? { asset_issuer: assetIssuer } : {}),
    balance: "0",
  };
}

/**
 * Turn a CAP-67 asset event into the payment object Horizon returns.
 *
 * CAP-67 gives every asset movement the same event shape, whether it happened in
 * a classic operation or in a contract, which is what makes it possible to
 * rebuild the Horizon payment feed on top of Stellar RPC.
 */
export function paymentFromEvent(event: RpcEvent): HorizonPayment | undefined {
  const topic = event.topic ?? [];
  if (topic.length === 0) {
    return undefined;
  }

  const name = symbolOf(topic[0]);
  if (name === undefined || !ASSET_EVENT_NAMES.includes(name)) {
    return undefined;
  }

  const amount = amountOf(event.value);
  if (amount === undefined) {
    return undefined;
  }

  const from = addressOf(topic[1]);
  const to = addressOf(topic[2]);
  if (from === undefined || to === undefined) {
    return undefined;
  }

  const asset = assetOf(dataMap(event.value).asset);
  const pagingToken = [event.ledger, event.transactionIndex, event.operationIndex].join("-");
  const type = name === "transfer" ? "payment" : name;

  return {
    id: pagingToken,
    paging_token: pagingToken,
    type,
    type_i: HORIZON_OPERATION_TYPES[type] ?? 1,
    transaction_hash: event.transactionHash ?? "",
    from,
    to,
    amount,
    asset_type: asset?.asset_type ?? "native",
    ...(asset?.asset_code !== undefined ? { asset_code: asset.asset_code } : {}),
    ...(asset?.asset_issuer !== undefined ? { asset_issuer: asset.asset_issuer } : {}),
    created_at: event.ledgerClosedAt,
    ledger: event.ledger,
  };
}

/** The amount of an asset event, in the base unit of the asset. */
export function amountOf(value: xdr.ScVal | undefined): string | undefined {
  if (!value || value.type !== "scvMap") {
    return undefined;
  }
  for (const entry of value.value ?? []) {
    const key = symbolOf(entry.key);
    if (key === "amount") {
      if (entry.val.type === "scvI128" || entry.val.type === "scvU128") {
        return scValToBigInt(entry.val).toString();
      }
      if (entry.val.type === "scvI64" || entry.val.type === "scvU64") {
        return entry.val.value.toString();
      }
    }
  }
  return undefined;
}

/** Turn a list of events into the payment objects Horizon would return. */
export function paymentsFromEvents(events: ReadonlyArray<RpcEvent>): HorizonPayment[] {
  const payments: HorizonPayment[] = [];
  for (const event of events) {
    const payment = paymentFromEvent(event);
    if (payment) {
      payments.push(payment);
    }
  }
  return payments;
}
