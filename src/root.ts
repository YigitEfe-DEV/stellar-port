import type { Link } from "./hal.js";
import { classifyUpstreamError, UpstreamError, type RpcBackend, type RpcVersionInfo } from "./rpc.js";

/** The version Port reports as `horizon_version`, prefixed so no client mistakes it for Horizon. */
export const PORT_VERSION = "port-0.1.0";

/** Unix seconds (RPC close times are decimal strings) to Horizon's `YYYY-MM-DDTHH:MM:SSZ`. */
export function closeTimeOf(unixSeconds: string): string {
  if (!/^\d{1,12}$/.test(unixSeconds)) {
    throw new UpstreamError("malformed", "closeTime", "not a Unix time: " + unixSeconds);
  }
  return new Date(Number(unixSeconds) * 1000).toISOString().replace(".000Z", "Z");
}

/**
 * Horizon's root `_links`, in Horizon's order (horizon/root.json, 2026-12-01
 * and 2026-12-03), every href from `publicBaseUrl`. Routes outside the Port
 * profile are advertised as Horizon does; they answer 501
 * `unsupported_endpoint`. `friendbot` is omitted: Horizon only writes it when
 * a friendbot URL is configured (testnet), and Port has no such setting.
 * `port_capabilities` is Port's extension.
 */
export function rootLinks(base: string): Record<string, Link> {
  return {
    account: { href: `${base}/accounts/{account_id}`, templated: true },
    accounts: { href: `${base}/accounts{?signer,sponsor,asset,liquidity_pool,cursor,limit,order}`, templated: true },
    account_transactions: { href: `${base}/accounts/{account_id}/transactions{?cursor,limit,order}`, templated: true },
    claimable_balances: { href: `${base}/claimable_balances{?asset,sponsor,claimant,cursor,limit,order}`, templated: true },
    assets: { href: `${base}/assets{?asset_code,asset_issuer,cursor,limit,order}`, templated: true },
    effects: { href: `${base}/effects{?cursor,limit,order}`, templated: true },
    fee_stats: { href: `${base}/fee_stats` },
    ledger: { href: `${base}/ledgers/{sequence}`, templated: true },
    ledgers: { href: `${base}/ledgers{?cursor,limit,order}`, templated: true },
    liquidity_pools: { href: `${base}/liquidity_pools{?reserves,account,cursor,limit,order}`, templated: true },
    offer: { href: `${base}/offers/{offer_id}`, templated: true },
    offers: { href: `${base}/offers{?selling,buying,seller,sponsor,cursor,limit,order}`, templated: true },
    operation: { href: `${base}/operations/{id}`, templated: true },
    operations: { href: `${base}/operations{?cursor,limit,order,include_failed}`, templated: true },
    order_book: { href: `${base}/order_book{?selling_asset_type,selling_asset_code,selling_asset_issuer,buying_asset_type,buying_asset_code,buying_asset_issuer,limit}`, templated: true },
    payments: { href: `${base}/payments{?cursor,limit,order,include_failed}`, templated: true },
    self: { href: `${base}/` },
    strict_receive_paths: { href: `${base}/paths/strict-receive{?source_assets,source_account,destination_account,destination_asset_type,destination_asset_issuer,destination_asset_code,destination_amount}`, templated: true },
    strict_send_paths: { href: `${base}/paths/strict-send{?destination_account,destination_assets,source_asset_type,source_asset_issuer,source_asset_code,source_amount}`, templated: true },
    trade_aggregations: { href: `${base}/trade_aggregations?base_asset_type={base_asset_type}&base_asset_code={base_asset_code}&base_asset_issuer={base_asset_issuer}&counter_asset_type={counter_asset_type}&counter_asset_code={counter_asset_code}&counter_asset_issuer={counter_asset_issuer}`, templated: true },
    trades: { href: `${base}/trades?base_asset_type={base_asset_type}&base_asset_code={base_asset_code}&base_asset_issuer={base_asset_issuer}&counter_asset_type={counter_asset_type}&counter_asset_code={counter_asset_code}&counter_asset_issuer={counter_asset_issuer}`, templated: true },
    transaction: { href: `${base}/transactions/{hash}`, templated: true },
    transactions: { href: `${base}/transactions{?cursor,limit,order}`, templated: true },
    port_capabilities: { href: `${base}/port/capabilities` },
  };
}

/**
 * `GET /` from getNetwork, getVersionInfo and getHealth (fixes D12).
 *
 * Field order follows horizon/root.json. Mapping (docs/endpoint-matrix.md, `GET /`):
 * - `network_passphrase`, `current_protocol_version`: getNetwork.
 * - `core_version`, `supported_protocol_version`: getVersionInfo
 *   (`captiveCoreVersion`, `protocolVersion`).
 * - `*_latest_ledger`, `history_elder_ledger`, `history_latest_ledger_closed_at`:
 *   getHealth. `history_elder_ledger` is the RPC window, not full history (by design).
 * - `core_supported_protocol_version`: RPC does not report it separately from
 *   its own; listed in `port_capabilities.unavailable_fields`, never guessed.
 *
 * getNetwork and getHealth are required: their failure is the response's
 * failure. A node without getVersionInfo (-32601) still answers, with the
 * fields it would have given listed as unavailable.
 */
export async function rootResource(
  backend: RpcBackend,
  base: string,
  configuredPassphrase: string | undefined,
): Promise<Record<string, unknown>> {
  if (!backend.getNetwork) {
    throw new UpstreamError("method_unavailable", "getNetwork", "the RPC backend does not implement getNetwork");
  }
  const [network, versionInfo, health] = await Promise.all([
    backend.getNetwork(),
    optional("getVersionInfo", backend.getVersionInfo?.bind(backend)),
    backend.getHealth(),
  ]);
  const unavailable: string[] = [];
  const field = <T>(name: string, value: T | null | undefined): Record<string, T> => {
    if (value === null || value === undefined) {
      unavailable.push(name);
      return {};
    }
    return { [name]: value };
  };
  const body = {
    _links: rootLinks(base),
    horizon_version: PORT_VERSION,
    ...field("core_version", versionInfo?.captiveCoreVersion),
    ingest_latest_ledger: health.latestLedger,
    history_latest_ledger: health.latestLedger,
    ...field("history_latest_ledger_closed_at", health.latestLedgerCloseTime !== undefined ? closeTimeOf(health.latestLedgerCloseTime) : null),
    history_elder_ledger: health.oldestLedger,
    core_latest_ledger: health.latestLedger,
    network_passphrase: network.passphrase,
    ...field("current_protocol_version", network.protocolVersion),
    ...field("supported_protocol_version", versionInfo?.protocolVersion),
    ...field("core_supported_protocol_version", null),
  };
  return {
    ...body,
    port_capabilities: {
      network_matches_config: configuredPassphrase === undefined ? "unknown" : configuredPassphrase === network.passphrase,
      unavailable_fields: unavailable,
    },
  };
}

async function optional(method: string, call: (() => Promise<RpcVersionInfo>) | undefined): Promise<RpcVersionInfo | null> {
  if (!call) return null;
  try {
    return await call();
  } catch (error) {
    if (classifyUpstreamError(method, error).kind === "method_unavailable") return null;
    throw error;
  }
}
