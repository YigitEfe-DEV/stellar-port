import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { probeCapabilities, startupNetworkCheck } from "../src/capabilities.js";
import { sdkRpcBackend } from "../src/rpc.js";
import { createPortServer, PortClient } from "../src/server.js";
import { answer, sdkServer } from "./support/sdk-server.js";

const now = () => new Date("2026-12-02T00:00:00Z");
const fast = { timeoutMs: 20, retries: 0 };

describe("probeCapabilities", () => {
  it("builds the manifest from the testnet fixtures", async () => {
    const { manifest } = await probeCapabilities(sdkRpcBackend(sdkServer()), { networkPassphrase: Networks.TESTNET, now });
    expect(manifest).toEqual({
      schema: "stellar-port/capabilities@1",
      network: { passphrase: Networks.TESTNET, matchesConfig: true },
      rpc: { version: "30.0.1-6b6ec60c8bde5a93984b6290065d3882d384b25d", protocolVersion: 30 },
      methods: { getNetwork: "available", getVersionInfo: "available", getHealth: "available", getLatestLedger: "available" },
      ledgers: { oldest: 5907248, latest: 6028207 },
      classicEvents: "unknown",
      probedAt: "2026-12-02T00:00:00.000Z",
    });
  });

  it("reports a network mismatch, and the CLI gate refuses to serve", async () => {
    const { manifest } = await probeCapabilities(sdkRpcBackend(sdkServer()), { networkPassphrase: Networks.PUBLIC, now });
    expect(manifest.network).toEqual({ passphrase: Networks.TESTNET, matchesConfig: false });
    const verdict = startupNetworkCheck(manifest, Networks.PUBLIC);
    expect(verdict.refuse).toBe(true);
    expect(verdict.message).toContain("network mismatch");
  });

  it("keeps the match unknown without a configured network, and does not refuse", async () => {
    const { manifest } = await probeCapabilities(sdkRpcBackend(sdkServer()), { now });
    expect(manifest.network.matchesConfig).toBe("unknown");
    expect(startupNetworkCheck(manifest, undefined).refuse).toBe(false);
  });

  it("marks a method the node does not implement as unavailable, and a timeout as unknown", async () => {
    const backend = sdkRpcBackend(
      sdkServer({
        getVersionInfo: async () => {
          throw { code: -32601, message: "method not found" };
        },
        _getLatestLedger: () => new Promise(() => {}),
      }),
      fast,
    );
    const { manifest, errors } = await probeCapabilities(backend, { networkPassphrase: Networks.TESTNET, now });
    expect(manifest.methods).toEqual({ getNetwork: "available", getVersionInfo: "unavailable", getHealth: "available", getLatestLedger: "unknown" });
    expect(manifest.rpc).toEqual({ version: null, protocolVersion: 30 });
    expect(errors.getLatestLedger).toMatch(/^timeout/);
  });

  it("treats a malformed answer as unknown, never as available", async () => {
    const backend = sdkRpcBackend(sdkServer({ getHealth: async () => ({ latestLedger: "6028207" }) }), fast);
    const { manifest } = await probeCapabilities(backend, { now });
    expect(manifest.methods.getHealth).toBe("unknown");
    expect(manifest.ledgers).toEqual({ oldest: null, latest: 6028208 });
  });

  it("keeps the network unknown when getNetwork cannot be reached", async () => {
    const backend = sdkRpcBackend(
      sdkServer({ getNetwork: () => Promise.reject(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })) }),
      { ...fast, sleep: async () => {} },
    );
    const { manifest } = await probeCapabilities(backend, { networkPassphrase: Networks.TESTNET, now });
    expect(manifest.network).toEqual({ passphrase: null, matchesConfig: "unknown" });
    expect(manifest.methods.getNetwork).toBe("unknown");
    const verdict = startupNetworkCheck(manifest, Networks.TESTNET);
    expect(verdict.refuse).toBe(false);
    expect(verdict.message).toContain("could not confirm");
  });
});

describe("GET / and GET /port/capabilities", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function serve(server: Parameters<typeof sdkRpcBackend>[0], passphrase?: string) {
    const client = new PortClient(sdkRpcBackend(server, fast), passphrase ? { networkPassphrase: passphrase } : {});
    const http = createPortServer(client, { publicBaseUrl: "https://port.example.com" });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    close = () => new Promise((resolve) => http.close(() => resolve()));
    return "http://127.0.0.1:" + (http.address() as AddressInfo).port;
  }

  it("answers the root from getNetwork, getVersionInfo and getHealth (D12)", async () => {
    const url = await serve(sdkServer(), Networks.TESTNET);
    const res = await fetch(url + "/");
    expect(res.status).toBe(200);
    const body = ((await res.json()) as any);
    const { _links, port_capabilities, ...fields } = body;
    expect(fields).toEqual({
      horizon_version: "port-0.1.0",
      core_version: "stellar-core 30.0.0 (0e49751aa9ddf892302cca02cea7f3f5d97df9f1)",
      ingest_latest_ledger: 6028207,
      history_latest_ledger: 6028207,
      // Same as horizon/root.json, captured in the same second.
      history_latest_ledger_closed_at: "2026-12-01T22:38:01Z",
      history_elder_ledger: 5907248,
      core_latest_ledger: 6028207,
      network_passphrase: Networks.TESTNET,
      current_protocol_version: 30,
      supported_protocol_version: 30,
    });
    expect(port_capabilities).toEqual({ network_matches_config: true, unavailable_fields: ["core_supported_protocol_version"] });
    expect(_links.self).toEqual({ href: "https://port.example.com/" });
    // Horizon's template (horizon/root.json); the full set is in root-links.test.ts.
    expect(_links.payments).toEqual({ href: "https://port.example.com/payments{?cursor,limit,order,include_failed}", templated: true });
  });

  it("uses the node's real passphrase, not the configured one", async () => {
    const url = await serve(sdkServer(), Networks.PUBLIC);
    const body = (await (await fetch(url + "/")).json()) as any;
    expect(body.network_passphrase).toBe(Networks.TESTNET);
    expect(body.port_capabilities.network_matches_config).toBe(false);
  });

  it("serves the capability manifest", async () => {
    const url = await serve(sdkServer({ getVersionInfo: () => answer("getVersionInfo") }), Networks.TESTNET);
    const res = await fetch(url + "/port/capabilities");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body = ((await res.json()) as any);
    expect(body.schema).toBe("stellar-port/capabilities@1");
    expect(body.network.matchesConfig).toBe(true);
    expect(body.ledgers).toEqual({ oldest: 5907248, latest: 6028207 });
  });
});
