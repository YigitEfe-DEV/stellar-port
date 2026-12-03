import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, get as httpGet, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { migrateSource } from "../src/codemod/index.js";

/**
 * Graceful shutdown of the real CLI (`src/cli.ts serve`) in a child process,
 * run through vite-node (a vitest dependency) so no build is needed. The RPC
 * is a local JSON-RPC server answering from the testnet fixtures; nothing
 * leaves 127.0.0.1.
 */

const ROOT = join(import.meta.dirname, "..");
const VITE_NODE = join(ROOT, "node_modules", "vite-node", "vite-node.mjs");
const RPC_FIXTURES = join(ROOT, "test", "fixtures", "testnet", "2026-12-01", "rpc");
const ANCHOR_HASH = "669098b5798a0c9713ce69813fff67b4a0ec0e34489bc3ac2381d16a20bbd411";

const fixtureResult = (name: string) => JSON.parse(readFileSync(join(RPC_FIXTURES, name + ".json"), "utf8")).body.result;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A JSON-RPC node answering from fixtures; `getTransaction` waits `slowMs`. */
async function fakeRpcNode(slowMs: () => number): Promise<string> {
  const results: Record<string, unknown> = {
    getHealth: fixtureResult("getHealth"),
    getNetwork: fixtureResult("getNetwork"),
    getVersionInfo: fixtureResult("getVersionInfo"),
    getLatestLedger: fixtureResult("getLatestLedger"),
    getTransaction: fixtureResult("getTransaction_anchor"),
  };
  const health = results.getHealth as { latestLedger: number };
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const call = JSON.parse(body) as { id: number; method: string };
      const reply = (payload: object) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...payload }));
      };
      if (call.method === "getEvents") {
        return reply({ result: { events: [], latestLedger: health.latestLedger, cursor: "" } });
      }
      const result = results[call.method];
      if (result === undefined) return reply({ error: { code: -32601, message: "method not found" } });
      if (call.method === "getTransaction" && slowMs() > 0) {
        setTimeout(() => reply({ result }), slowMs());
        return;
      }
      reply({ result });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface Child {
  readonly process: ChildProcess;
  readonly url: string;
  stderr(): string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
}

async function startPort(rpcUrl: string, extra: string[] = []): Promise<Child> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [VITE_NODE, "src/cli.ts", "serve", "--rpc", rpcUrl, "--port", String(port), "--network", Networks.TESTNET, "--rpc-retries", "0", ...extra],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal, at: performance.now() })),
  );
  await new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("the bridge listens on")) resolve();
    });
    void exited.then(({ code }) => reject(new Error("port exited early with " + code + ": " + stderr)));
  });
  return { process: child, url: "http://127.0.0.1:" + port, stderr: () => stderr, exited };
}

function logLines(stderr: string): Array<Record<string, unknown>> {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function openStream(url: string): Promise<{ response: IncomingMessage; ended: Promise<void> }> {
  return new Promise((resolve, reject) => {
    httpGet(url + "/payments?cursor=now", { headers: { accept: "text/event-stream" } }, (response) => {
      response.resume();
      resolve({ response, ended: new Promise((done) => response.on("end", () => done())) });
    }).on("error", reject);
  });
}

/** A request whose outcome is captured instead of thrown. */
function capture(promise: Promise<Response>): Promise<{ status: number; body: string } | { error: string }> {
  return promise.then(
    async (response) => ({ status: response.status, body: await response.text() }),
    (error: unknown) => ({ error: String(error) }),
  );
}

describe("graceful shutdown (child process)", () => {
  it("on SIGTERM ends streams, finishes in-flight requests, refuses new connections and exits 0", async () => {
    let slow = 0;
    const rpcUrl = await fakeRpcNode(() => slow);
    const port = await startPort(rpcUrl, ["--shutdown-timeout", "10"]);

    const stream = await openStream(port.url);
    expect(stream.response.statusCode).toBe(200);
    slow = 1_500;
    const inFlight = capture(fetch(port.url + "/transactions/" + ANCHOR_HASH));
    await new Promise((resolve) => setTimeout(resolve, 200));

    const signalled = performance.now();
    port.process.kill("SIGTERM");
    await stream.ended;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const late = await capture(fetch(port.url + "/"));
    expect(late).toMatchObject({ error: expect.stringContaining("fetch failed") });

    const answered = await inFlight;
    expect(answered).toMatchObject({ status: 200 });
    expect(JSON.parse((answered as { body: string }).body).hash).toBe(ANCHOR_HASH);

    const exit = await port.exited;
    expect(exit).toMatchObject({ code: 0, signal: null });
    const log = logLines(port.stderr());
    expect(log.find((line) => line.msg === "shutting down")).toMatchObject({ level: "info", signal: "SIGTERM", timeout_ms: 10_000 });
    expect(log.find((line) => line.msg === "drained")).toMatchObject({ streams_closed: 1 });
    // Waited for the 1.5 s request, not for the 10 s budget.
    expect(exit.at - signalled).toBeLessThan(8_000);
  });

  it("destroys requests still running after --shutdown-timeout and exits 0", async () => {
    let slow = 0;
    const rpcUrl = await fakeRpcNode(() => slow);
    const port = await startPort(rpcUrl, ["--shutdown-timeout", "0.5", "--rpc-timeout", "20000"]);
    slow = 15_000;
    const inFlight = capture(fetch(port.url + "/transactions/" + ANCHOR_HASH));
    await new Promise((resolve) => setTimeout(resolve, 200));

    const signalled = performance.now();
    port.process.kill("SIGTERM");
    const exit = await port.exited;
    expect(exit).toMatchObject({ code: 0, signal: null });
    expect(exit.at - signalled).toBeGreaterThanOrEqual(450);
    expect(exit.at - signalled).toBeLessThan(5_000);
    expect(await inFlight).toMatchObject({ error: expect.any(String) });
  });

  it("drains on SIGINT too", async () => {
    const rpcUrl = await fakeRpcNode(() => 0);
    const port = await startPort(rpcUrl);
    expect((await fetch(port.url + "/transactions/" + ANCHOR_HASH)).status).toBe(200);
    port.process.kill("SIGINT");
    expect(await port.exited).toMatchObject({ code: 0, signal: null });
  });
});

describe("--log-level (child process)", () => {
  it("logs a JSON startup line on stderr and keeps the stdout line", async () => {
    const rpcUrl = await fakeRpcNode(() => 0);
    const port = await startPort(rpcUrl + "/?apikey=hunter2");
    port.process.kill("SIGTERM");
    await port.exited;
    const listening = logLines(port.stderr()).find((line) => line.msg === "listening");
    expect(listening).toMatchObject({ level: "info", service: "stellar-port", host: "127.0.0.1", max_streams: 1000, sse_heartbeat_s: 15, shutdown_timeout_s: 10 });
    expect(listening?.rpc_host).toBe(new URL(rpcUrl).host);
    expect(port.stderr()).not.toContain("hunter2");
  });

  it("drops lines under the level", async () => {
    const rpcUrl = await fakeRpcNode(() => 0);
    const port = await startPort(rpcUrl, ["--log-level", "warn"]);
    port.process.kill("SIGTERM");
    expect(await port.exited).toMatchObject({ code: 0 });
    expect(logLines(port.stderr()).filter((line) => line.level === "info" || line.level === "debug")).toEqual([]);
  });

  it("refuses an unknown level", async () => {
    const rpcUrl = await fakeRpcNode(() => 0);
    await expect(startPort(rpcUrl, ["--log-level", "verbose"])).rejects.toThrow(/--log-level must be debug, info, warn or error/);
  });
});

describe("codemod --target (child process)", () => {
  const SOURCE = 'import { Horizon } from "@stellar/stellar-sdk";\nconst server = new Horizon.Server(url);\n';
  const migrate = migrateSource as (source: string, options?: { target?: "port" | "rpc" }) => ReturnType<typeof migrateSource>;
  // The RPC target is Person 2's work on main; before the merge this branch
  // ignores the option, so the rpc case runs only where it is implemented.
  const rpcSupported = migrate(SOURCE, { target: "rpc" }).source !== migrate(SOURCE).source;

  function codemod(args: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "port-codemod-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "app.ts");
    writeFileSync(file, SOURCE);
    const run = spawnSync(process.execPath, [VITE_NODE, "src/cli.ts", "codemod", ...args, file], { cwd: ROOT, encoding: "utf8" });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  }

  it("defaults to the port target", () => {
    const byDefault = codemod([]);
    expect(byDefault.status).toBe(0);
    expect(byDefault.stdout).toBe(migrate(SOURCE).source);
    expect(codemod(["--target", "port"]).stdout).toBe(byDefault.stdout);
  });

  it("refuses an unknown target", () => {
    const run = codemod(["--target", "horizon"]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--target must be port or rpc");
  });

  it.skipIf(!rpcSupported)("passes --target rpc to migrateSource", () => {
    const run = codemod(["--target", "rpc"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(migrate(SOURCE, { target: "rpc" }).source);
  });
});
