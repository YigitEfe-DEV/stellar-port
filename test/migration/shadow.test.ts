import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createShadowProxy, redactHeaders, type ShadowOptions } from "../../src/migration/shadow/index.js";

const clock = () => new Date("2026-12-03T00:00:00.000Z");
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
});

interface Hit {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

async function upstream(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      handler(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, hits };
}

const json = (body: unknown, status = 200) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function proxy(options: ShadowOptions) {
  const shadow = createShadowProxy(options);
  servers.push(shadow.server);
  await new Promise<void>((resolve) => shadow.server.listen(0, "127.0.0.1", resolve));
  return { shadow, url: "http://127.0.0.1:" + (shadow.server.address() as AddressInfo).port };
}

const record = { id: "1", amount: "1.0000000" };

describe("shadow mode", () => {
  it("serves the primary response and mirrors GET to the candidate", async () => {
    const primary = await upstream(json(record));
    const candidate = await upstream(json({ id: "1", amount: "2.0000000" }));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    const response = await fetch(url + "/payments?limit=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(record);
    await shadow.drain();
    expect(primary.hits).toHaveLength(1);
    expect(candidate.hits.map((h) => [h.method, h.url])).toEqual([["GET", "/payments?limit=1"]]);
    const report = shadow.report({ network: "testnet", clock });
    expect(report.totals).toEqual({ compared: 1, equivalent: 0, unknown: 0, mismatched: 1, financialMismatches: 1 });
    expect(report.mismatches[0]).toMatchObject({ category: "incorrect_amount", request: "/payments?limit=1" });
    expect(report.generatedAt).toBe("2026-12-03T00:00:00.000Z");
  });

  it("forwards POST /transactions to the primary exactly once and never mirrors it", async () => {
    const primary = await upstream(json({ hash: "abc", successful: true }));
    const candidate = await upstream(json({}));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    const tx = "tx=AAAAAgAAAAB";
    const response = await fetch(url + "/transactions", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tx,
    });
    expect(await response.json()).toEqual({ hash: "abc", successful: true });
    for (const method of ["PUT", "PATCH", "DELETE"]) await (await fetch(url + "/x", { method })).text();
    await shadow.drain();
    expect(primary.hits.filter((h) => h.url === "/transactions")).toEqual([
      expect.objectContaining({ method: "POST", body: tx }),
    ]);
    expect(primary.hits).toHaveLength(4);
    expect(candidate.hits).toHaveLength(0);
    expect(shadow.stats).toMatchObject({ forwarded: 4, mirrored: 0, notMirroredMethod: 4, compared: 0 });
  });

  it("does not forward a failed submission twice", async () => {
    const primary = await upstream(json({ type: "x/timeout", status: 504 }, 504));
    const candidate = await upstream(json({}));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    const response = await fetch(url + "/transactions", { method: "POST", body: "tx=1" });
    expect(response.status).toBe(504);
    await shadow.drain();
    expect(primary.hits).toHaveLength(1);
    expect(candidate.hits).toHaveLength(0);
  });

  it("isolates the client from a hanging candidate", async () => {
    const primary = await upstream(json(record));
    const candidate = await upstream(() => {
      // never answers
    });
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url, candidateTimeoutMs: 1500 });
    const started = Date.now();
    const response = await fetch(url + "/payments");
    expect(await response.json()).toEqual(record);
    // The client is answered long before the candidate times out.
    expect(Date.now() - started).toBeLessThan(1000);
    await shadow.drain();
    expect(shadow.stats.candidateErrors).toBe(1);
    expect(shadow.report({ network: "testnet", clock }).totals).toMatchObject({ compared: 1, unknown: 1, equivalent: 0 });
  });

  it("isolates the client from an unreachable candidate", async () => {
    const primary = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: "http://127.0.0.1:1" });
    expect(await (await fetch(url + "/payments")).json()).toEqual(record);
    await shadow.drain();
    expect(shadow.report({ network: "testnet", clock }).totals).toMatchObject({ unknown: 1, mismatched: 0 });
  });

  it("lists each mirrored case with the unknown reason in the report", async () => {
    const primary = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: "http://127.0.0.1:1" });
    await (await fetch(url + "/payments?limit=1")).json();
    await shadow.drain();
    const report = shadow.report({ network: "testnet", clock });
    expect(report.cases).toEqual([{ endpoint: "/payments", request: "/payments?limit=1", outcome: "unknown", reason: "candidate error: TypeError" }]);
    expect(report.truncatedMismatches).toBe(0);
  });

  it("answers 502 once when the primary is down, without mirroring", async () => {
    const candidate = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: "http://127.0.0.1:1", candidate: candidate.url });
    expect((await fetch(url + "/payments")).status).toBe(502);
    await shadow.drain();
    expect(candidate.hits).toHaveLength(0);
  });

  it("redacts secrets in logs and does not mirror them", async () => {
    const primary = await upstream(json(record));
    const candidate = await upstream(json(record));
    const lines: string[] = [];
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url, log: (l) => lines.push(l) });
    await (await fetch(url + "/payments", { headers: { authorization: "Bearer s3cret", cookie: "sid=s3cret", "x-api-key": "s3cret" } })).text();
    await shadow.drain();
    expect(lines.join("\n")).not.toContain("s3cret");
    expect(lines.join("\n")).toContain("[redacted]");
    expect(primary.hits[0]!.headers.authorization).toBe("Bearer s3cret");
    expect(candidate.hits[0]!.headers.authorization).toBeUndefined();
    expect(candidate.hits[0]!.headers.cookie).toBeUndefined();
    expect(redactHeaders({ Authorization: "x" } as never)).toEqual({ Authorization: "[redacted]" });
  });

  it("bounds the comparison queue and drops the overflow", async () => {
    const primary = await upstream(json(record));
    const release: Array<() => void> = [];
    const candidate = await upstream((req, res) => release.push(() => json(record)(req, res)));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url, queueLimit: 2, concurrency: 1 });
    for (let i = 0; i < 5; i++) expect(await (await fetch(url + "/payments?i=" + i)).json()).toEqual(record);
    expect(shadow.stats).toMatchObject({ forwarded: 5, mirrored: 2, dropped: 3 });
    while (shadow.stats.compared < 2) {
      release.splice(0).forEach((r) => r());
      await new Promise((r) => setTimeout(r, 10));
    }
    await shadow.drain();
    expect(shadow.report({ network: "testnet", clock }).totals).toMatchObject({ compared: 2, equivalent: 2 });
  });

  it("mirrors HEAD as a status-only comparison", async () => {
    const primary = await upstream(json(record));
    const candidate = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    expect((await fetch(url + "/payments", { method: "HEAD" })).status).toBe(200);
    await shadow.drain();
    expect(candidate.hits.map((h) => h.method)).toEqual(["HEAD"]);
    expect(shadow.report({ network: "testnet", clock }).totals).toMatchObject({ compared: 1, equivalent: 1 });
  });

  it("decodes a gzip primary body for comparison and passes it through unchanged", async () => {
    const primary = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipSync(JSON.stringify(record)));
    });
    const candidate = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    expect(await (await fetch(url + "/payments")).json()).toEqual(record);
    await shadow.drain();
    expect(shadow.report({ network: "testnet", clock }).totals).toMatchObject({ equivalent: 1 });
  });

  it("proxies event streams without mirroring them", async () => {
    const primary = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: {}\n\n");
    });
    const candidate = await upstream(json(record));
    const { shadow, url } = await proxy({ primary: primary.url, candidate: candidate.url });
    expect(await (await fetch(url + "/payments", { headers: { accept: "text/event-stream" } })).text()).toBe("data: {}\n\n");
    await shadow.drain();
    expect(candidate.hits).toHaveLength(0);
    expect(shadow.stats.notMirroredOther).toBe(1);
  });
});
