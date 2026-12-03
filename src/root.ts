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

/** The root links of the routes Port serves. Out-of-profile Horizon routes are not advertised. */
export function rootLinks(base: string): Record<string, Link> {
  return {
    account: { href: `${base}/accounts/{account_id}`, templated: true },
    ledger: { href: `${base}/ledgers/{sequence}`, templated: true },
    ledgers: { href: `${base}/ledgers{?cursor,limit,order}`, templated: true },
    payments: { href: `${base}/payments{?cursor,limit,order}`, templated: true },
    self: { href: `${base}/` },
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
