import type { CapabilityManifest } from "./contracts.js";
import { classifyUpstreamError, type RpcBackend, type RpcHealth, type RpcLatestLedger, type RpcNetwork, type RpcVersionInfo } from "./rpc.js";

/**
 * What the upstream RPC node can do, from four cheap read calls:
 * getNetwork, getVersionInfo, getHealth, getLatestLedger
 * (https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods).
 *
 * A method is `available` when it answered with the documented shape,
 * `unavailable` only when the node said so (JSON-RPC -32601 "method not
 * found"), and `unknown` otherwise: not probed (the backend has no such
 * method), timed out, unreachable, or malformed. Unknown is never reported as
 * supported (roadmap week 02).
 */

export const PROBED_METHODS = ["getNetwork", "getVersionInfo", "getHealth", "getLatestLedger"] as const;

export interface ProbeOptions {
  /** The passphrase Port is configured for; absent means the match is `unknown`. */
  readonly networkPassphrase?: string;
  /** Clock, for tests. */
  readonly now?: () => Date;
}

/** The probe results, kept for `GET /` which needs more than the manifest carries. */
export interface CapabilityProbe {
  readonly manifest: CapabilityManifest;
  readonly network: RpcNetwork | null;
  readonly versionInfo: RpcVersionInfo | null;
  readonly health: RpcHealth | null;
  readonly latestLedger: RpcLatestLedger | null;
  /** Why a probed method is not `available`. */
  readonly errors: Readonly<Record<string, string>>;
}

type Outcome<T> = { status: "available"; value: T } | { status: "unavailable" | "unknown"; error: string };

async function probe<T>(method: string, call: (() => Promise<T>) | undefined): Promise<Outcome<T>> {
  if (!call) {
    return { status: "unknown", error: "not probed: the backend does not implement " + method };
  }
  try {
    return { status: "available", value: await call() };
  } catch (error) {
    const upstream = classifyUpstreamError(method, error);
    return { status: upstream.kind === "method_unavailable" ? "unavailable" : "unknown", error: upstream.kind + ": " + upstream.message };
  }
}

/** Probe the node. Never throws: every failure lands in the manifest as `unknown` or `unavailable`. */
export async function probeCapabilities(backend: RpcBackend, options: ProbeOptions = {}): Promise<CapabilityProbe> {
  const [network, versionInfo, health, latest] = await Promise.all([
    probe("getNetwork", backend.getNetwork?.bind(backend)),
    probe("getVersionInfo", backend.getVersionInfo?.bind(backend)),
    probe("getHealth", backend.getHealth.bind(backend)),
    probe("getLatestLedger", backend.getLatestLedger?.bind(backend)),
  ]);
  const value = <T>(o: Outcome<T>): T | null => (o.status === "available" ? o.value : null);
  const net = value(network);
  const version = value(versionInfo);
  const h = value(health);
  const l = value(latest);

  const passphrase = net?.passphrase ?? null;
  const matchesConfig: boolean | "unknown" =
    passphrase === null || options.networkPassphrase === undefined ? "unknown" : passphrase === options.networkPassphrase;

  const errors: Record<string, string> = {};
  const methods: Record<string, "available" | "unavailable" | "unknown"> = {};
  for (const [name, outcome] of [
    ["getNetwork", network],
    ["getVersionInfo", versionInfo],
    ["getHealth", health],
    ["getLatestLedger", latest],
  ] as const) {
    methods[name] = outcome.status;
    if (outcome.status !== "available") errors[name] = outcome.error;
  }

  const manifest: CapabilityManifest = {
    schema: "stellar-port/capabilities@1",
    network: { passphrase, matchesConfig },
    rpc: {
      version: version?.version ?? null,
      // getNetwork reports the protocol the network runs; getVersionInfo the one the build supports.
      protocolVersion: net?.protocolVersion ?? version?.protocolVersion ?? l?.protocolVersion ?? null,
    },
    methods,
    ledgers: { oldest: h?.oldestLedger ?? null, latest: h?.latestLedger ?? l?.sequence ?? null },
    // Not probed: verifying CAP-67 unified events needs a known classic
    // payment in the window. Reported as unknown, never as supported.
    classicEvents: "unknown",
    probedAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  return { manifest, network: net, versionInfo: version, health: h, latestLedger: l, errors };
}

/**
 * Startup gate for the CLI: refuse to serve a network other than the
 * configured one. A node that cannot be asked (`unknown`) is reported but not
 * refused, so a transient outage at boot does not keep Port down; every
 * response then surfaces the upstream error itself.
 */
export function startupNetworkCheck(manifest: CapabilityManifest, configured: string | undefined): { refuse: boolean; message: string | null } {
  if (manifest.network.matchesConfig === false) {
    return {
      refuse: true,
      message:
        "network mismatch: configured passphrase " + JSON.stringify(configured) +
        " but the RPC node serves " + JSON.stringify(manifest.network.passphrase),
    };
  }
  if (manifest.network.matchesConfig === "unknown") {
    return {
      refuse: false,
      message:
        configured === undefined
          ? "no --network configured; the RPC node serves " + JSON.stringify(manifest.network.passphrase)
          : "could not confirm the network of the RPC node (getNetwork " + manifest.methods.getNetwork + ")",
    };
  }
  return { refuse: false, message: null };
}
