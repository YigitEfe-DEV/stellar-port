import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import type { PortMetrics } from "../src/contracts.js";
import { instrumentBackend } from "../src/metrics.js";
import { UpstreamError } from "../src/rpc.js";
import { createPortServer, PortClient, routeOf } from "../src/server.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

const A = keypair(1).publicKey();
const B = keypair(2).publicKey();

class FakeMetrics implements PortMetrics {
  readonly requests: Array<[string, number]> = [];
  readonly upstream: Array<[string, string]> = [];
  observeRequest(route: string, status: number, durationMs: number): void {
    expect(durationMs).toBeGreaterThanOrEqual(0);
    this.requests.push([route, status]);
  }
  observeUpstream(method: string, outcome: "ok" | "error" | "timeout", durationMs: number): void {
    expect(durationMs).toBeGreaterThanOrEqual(0);
    this.upstream.push([method, outcome]);
  }
  render(): string {
    return "# TYPE port_requests_total counter\nport_requests_total 1\n";
  }
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function serve(rpc: FakeRpc, metrics?: PortMetrics): Promise<string> {
  const client = new PortClient(rpc, { networkPassphrase: Networks.TESTNET, ...(metrics ? { metrics } : {}) });
  const server = createPortServer(client, { publicBaseUrl: "https://port.example.com" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise((resolve) => server.close(() => resolve()));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

/** `close` fires after the client has the body; give the event loop a turn. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("metrics wiring", () => {
  it("serves render() at /metrics in the Prometheus text format", async () => {
    const url = await serve(new FakeRpc(1, 2), new FakeMetrics());
    const res = await fetch(url + "/metrics");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(await res.text()).toBe("# TYPE port_requests_total counter\nport_requests_total 1\n");
  });

  it("answers 404 at /metrics without metrics", async () => {
    const url = await serve(new FakeRpc(1, 2));
    expect((await fetch(url + "/metrics")).status).toBe(404);
  });

  it("reports requests by route template, never the raw path", async () => {
    const metrics = new FakeMetrics();
    const rpc = new FakeRpc(1_000, 2_000);
    rpc.addPaymentTransaction(1_000, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    const url = await serve(rpc, metrics);
    await (await fetch(url + `/accounts/${A}/payments?limit=1`)).json();
    await (await fetch(url + "/transactions/" + "00".repeat(32))).json();
    await (await fetch(url + "/offers/7")).json();
    await (await fetch(url + "/no/such/path")).json();
    await settle();
    expect(metrics.requests).toEqual([
      ["/accounts/{id}/payments", 200],
      ["/transactions/{hash}", 404],
      ["/offers", 501],
      ["unmatched", 404],
    ]);
    expect(JSON.stringify(metrics.requests)).not.toContain(A);
  });

  it("reports every RPC call by method and outcome", async () => {
    const metrics = new FakeMetrics();
    const rpc = new FakeRpc(1_000, 2_000);
    const url = await serve(rpc, metrics);
    await (await fetch(url + "/")).json();
    expect(metrics.upstream.map(([m]) => m).sort()).toEqual(["getHealth", "getNetwork", "getVersionInfo"]);
    expect(metrics.upstream.every(([, o]) => o === "ok")).toBe(true);
  });

  it("labels a timed-out call `timeout` and another failure `error`", async () => {
    const metrics = new FakeMetrics();
    const rpc = new FakeRpc(1, 2);
    rpc.getHealth = async () => {
      throw new UpstreamError("timeout", "getHealth", "slow");
    };
    rpc.getNetwork = async () => {
      throw new Error("boom");
    };
    const backend = instrumentBackend(rpc, metrics);
    await expect(backend.getHealth()).rejects.toThrow();
    await expect(backend.getNetwork!()).rejects.toThrow();
    expect(metrics.upstream).toEqual([
      ["getHealth", "timeout"],
      ["getNetwork", "error"],
    ]);
  });

  it("keeps serving when a metrics hook throws", async () => {
    const metrics = new FakeMetrics();
    metrics.observeRequest = () => {
      throw new Error("broken");
    };
    metrics.observeUpstream = () => {
      throw new Error("broken");
    };
    const url = await serve(new FakeRpc(1, 2), metrics);
    expect((await fetch(url + "/")).status).toBe(200);
  });

  it("maps paths to bounded route templates", () => {
    expect(routeOf("/ledgers/6028204")).toBe("/ledgers/{sequence}");
    expect(routeOf(`/accounts/${A}`)).toBe("/accounts/{id}");
    expect(routeOf(`/accounts/${A}/effects`)).toBe("/accounts/{id}/effects");
    expect(routeOf("/payments")).toBe("/payments");
  });
});
