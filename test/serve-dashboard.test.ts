import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDashboardServer, isInside } from "../scripts/serve-dashboard.mjs";

/** Raw GET so the path reaches the server without client-side normalisation. */
function get(server: Server, path: string, method = "GET"): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

const listen = (server: Server) => new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const close = (server: Server) => new Promise<void>((r) => server.close(() => r()));

describe("serve-dashboard", () => {
  let base: string;
  let server: Server;
  let live: Server;
  const upstreamCalls: string[] = [];

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), "sp-dash-"));
    const root = join(base, "root");
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<!doctype html><title>t</title>");
    writeFileSync(join(root, "app.js"), "export {};");
    writeFileSync(join(root, "data", "parity.json"), '{"schema":"stellar-port/parity@1"}');
    writeFileSync(join(root, "data", "notes.txt"), "x");
    writeFileSync(join(base, "secret.txt"), "outside");
    symlinkSync(join(base, "secret.txt"), join(root, "link.txt"));

    // A local fake Port; no network.
    live = (await import("node:http")).createServer((req, res) => {
      upstreamCalls.push(req.url ?? "");
      if (req.url === "/metrics") return void res.end("stellar_port_http_requests_total{route=\"/\",code=\"200\"} 1\n");
      res.statusCode = 404;
      res.end('{"status":404}');
    });
    await listen(live);
    const { port } = live.address() as AddressInfo;
    server = createDashboardServer({ root, portUrl: `http://127.0.0.1:${port}` });
    await listen(server);
  });

  afterAll(async () => {
    await close(server);
    await close(live);
    rmSync(base, { recursive: true, force: true });
  });

  it("serves files with types and security headers", async () => {
    const index = await get(server, "/");
    expect(index.status).toBe(200);
    expect(index.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(index.headers["x-content-type-options"]).toBe("nosniff");
    expect((await get(server, "/app.js")).headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect((await get(server, "/missing.js")).status).toBe(404);
  });

  it("refuses path traversal in every encoding and symlinks out of root", async () => {
    for (const path of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/..%2fsecret.txt",
      "/..%5csecret.txt",
      "/data/../../secret.txt",
      "/data/%2e%2e%2f%2e%2e%2fsecret.txt",
      "/%00",
      "/%E0%A4%A",
      "/link.txt",
    ]) {
      const res = await get(server, path);
      expect(res.status, path).not.toBe(200);
      expect(res.body, path).not.toContain("outside");
    }
  });

  it("lists and serves only JSON reports from the data directory", async () => {
    const index = await get(server, "/data/index.json");
    expect(JSON.parse(index.body)).toEqual({ files: ["parity.json"], live: true });
    expect((await get(server, "/data/parity.json")).status).toBe(200);
    expect((await get(server, "/data/notes.txt")).status).toBe(404);
  });

  it("allows GET and HEAD only", async () => {
    expect((await get(server, "/", "POST")).status).toBe(405);
    const head = await get(server, "/", "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
  });

  it("proxies only the two fixed live paths to the configured Port", async () => {
    const metrics = await get(server, "/live/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain("stellar_port_http_requests_total");
    const caps = await get(server, "/live/capabilities");
    expect(caps.status).toBe(404);
    expect((await get(server, "/live/../accounts")).status).toBe(404);
    expect(upstreamCalls).toEqual(["/metrics", "/port/capabilities"]);
  });

  it("disables live paths without --port-url", async () => {
    const plain = createDashboardServer({ root: join(base, "root") });
    await listen(plain);
    try {
      expect((await get(plain, "/live/metrics")).status).toBe(404);
      expect(JSON.parse((await get(plain, "/data/index.json")).body).live).toBe(false);
    } finally {
      await close(plain);
    }
  });

  it("isInside does not accept sibling prefixes", () => {
    expect(isInside("/a/root", "/a/root/x")).toBe(true);
    expect(isInside("/a/root", "/a/rootkit/x")).toBe(false);
  });
});
