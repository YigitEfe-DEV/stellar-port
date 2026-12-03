import { get as httpGet, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { createPrometheusMetrics } from "../src/observability/index.js";
import { createPortServer, PortClient, type PortOptions } from "../src/server.js";
import { SSE_HEARTBEAT_FRAME, SseStreams, sseStreamsOf } from "../src/sse.js";
import { FakeRpc, keypair } from "./support/fake-rpc.js";

/**
 * Operational behaviour of the payment event stream: headers, heartbeat,
 * per-process stream limit, open-stream gauge and closeAll (shutdown).
 * Real sockets; only setInterval/clearInterval are faked, so the heartbeat
 * can be driven without waiting 15 s.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function serve(options: Partial<PortOptions> = {}, rpc = new FakeRpc(1_000, 2_000)): Promise<{ url: string; server: Server }> {
  const client = new PortClient(rpc, { networkPassphrase: Networks.TESTNET });
  const server = createPortServer(client, { publicBaseUrl: "https://port.example.com", ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, server };
}

interface OpenStream {
  readonly response: IncomingMessage;
  /** Everything received so far. */
  text(): string;
  /** Resolves when the server ends the stream. */
  readonly ended: Promise<void>;
  close(): void;
}

/** Open an event stream with node:http so chunks can be read as they arrive. */
function openStream(url: string): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const request = httpGet(url + "/payments?cursor=now", { headers: { accept: "text/event-stream" } }, (response) => {
      let received = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (received += chunk));
      const ended = new Promise<void>((done) => response.on("end", () => done()));
      const stream: OpenStream = { response, text: () => received, ended, close: () => request.destroy() };
      cleanups.push(() => stream.close());
      resolve(stream);
    });
    request.on("error", reject);
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  response.setEncoding("utf8");
  let body = "";
  for await (const chunk of response) body += chunk;
  return body;
}

const until = async (condition: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setImmediate(resolve));
  }
};

describe("event stream headers", () => {
  it("disables proxy buffering and caching", async () => {
    const { url } = await serve();
    const stream = await openStream(url);
    expect(stream.response.statusCode).toBe(200);
    expect(stream.response.headers["content-type"]).toBe("text/event-stream");
    expect(stream.response.headers["x-accel-buffering"]).toBe("no");
    expect(stream.response.headers["cache-control"]).toBe("no-cache");
  });
});

describe("event stream heartbeat", () => {
  it("writes a keepalive comment every heartbeat interval", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { url } = await serve({ sse: { heartbeatMs: 15_000 } });
    const stream = await openStream(url);
    vi.advanceTimersByTime(14_999);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.text()).toBe("");
    vi.advanceTimersByTime(1);
    await until(() => stream.text() === SSE_HEARTBEAT_FRAME);
    vi.advanceTimersByTime(30_000);
    await until(() => stream.text() === SSE_HEARTBEAT_FRAME.repeat(3));
    expect(SSE_HEARTBEAT_FRAME).toBe(": keepalive\n\n");
  });

  it("writes nothing when the heartbeat is 0", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { url } = await serve({ sse: { heartbeatMs: 0 } });
    const stream = await openStream(url);
    vi.advanceTimersByTime(120_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.text()).toBe("");
  });

  it("stops the heartbeat when the client goes away", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { url, server } = await serve({ sse: { heartbeatMs: 1_000 } });
    const stream = await openStream(url);
    await until(() => sseStreamsOf(server)?.size === 1);
    expect(vi.getTimerCount()).toBe(1);
    stream.close();
    await until(() => sseStreamsOf(server)?.size === 0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("event stream limit", () => {
  it("answers 503 over --max-streams and admits again once a stream closes", async () => {
    const { url, server } = await serve({ sse: { maxStreams: 1 } });
    const first = await openStream(url);
    expect(first.response.statusCode).toBe(200);

    const refused = await new Promise<IncomingMessage>((resolve) =>
      httpGet(url + "/payments?cursor=now", { headers: { accept: "text/event-stream" } }, resolve),
    );
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
    expect(refused.headers["retry-after"]).toBe("5");
    const problem = JSON.parse(await readBody(refused));
    expect(problem).toMatchObject({
      type: "https://stellar.org/horizon-errors/service_unavailable",
      status: 503,
      extras: { reason: "stream_limit", max_streams: "1" },
    });

    // A plain page is not a stream and is not limited.
    expect((await fetch(url + "/payments?limit=1")).status).toBe(200);

    first.close();
    await until(() => sseStreamsOf(server)?.size === 0);
    const again = await openStream(url);
    expect(again.response.statusCode).toBe(200);
  });

  it("does not count a stream refused before it opened", async () => {
    const { url, server } = await serve({ sse: { maxStreams: 1 } });
    // A cursor below the RPC window is refused with 410 before the stream opens.
    const refused = await fetch(url + "/payments?cursor=12884901888", { headers: { accept: "text/event-stream" } });
    expect(refused.status).toBe(410);
    await until(() => sseStreamsOf(server)?.size === 0);
    expect((await openStream(url)).response.statusCode).toBe(200);
  });

  it("validates its limits", () => {
    expect(() => new SseStreams({ heartbeatMs: -1 })).toThrow();
    expect(() => new SseStreams({ maxStreams: 1.5 })).toThrow();
    expect(new SseStreams()).toMatchObject({ heartbeatMs: 15_000, maxStreams: 0 });
  });
});

describe("open stream gauge", () => {
  it("reports the open streams of the server", async () => {
    let server: Server | undefined;
    const metrics = createPrometheusMetrics({
      gauges: [{ name: "sse_open_streams", help: "Event streams open right now.", read: () => (server ? sseStreamsOf(server)?.size ?? 0 : 0) }],
    });
    const served = await serve({ metrics });
    server = served.server;
    const gauge = async () => /stellar_port_sse_open_streams (\d+)/.exec(await (await fetch(served.url + "/metrics")).text())?.[1];
    expect(await gauge()).toBe("0");
    const stream = await openStream(served.url);
    expect(await gauge()).toBe("1");
    stream.close();
    await until(() => sseStreamsOf(served.server)?.size === 0);
    expect(await gauge()).toBe("0");
  });
});

describe("closeAll", () => {
  it("ends open streams and refuses new ones with 503 shutting_down", async () => {
    const { url, server } = await serve();
    const stream = await openStream(url);
    await until(() => sseStreamsOf(server)?.size === 1);
    expect(sseStreamsOf(server)?.closeAll()).toBe(1);
    await stream.ended;
    const refused = await fetch(url + "/payments?cursor=now", { headers: { accept: "text/event-stream" } });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("connection")).toBe("close");
    expect(((await refused.json()) as any).extras).toEqual({ reason: "shutting_down" });
  });
});

describe("request error log", () => {
  it("logs 5xx answers and failed streams with route template and redacted message", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const { createLogger } = await import("../src/observability/index.js");
    const { UpstreamError } = await import("../src/rpc.js");
    const logger = createLogger({ write: (line) => void lines.push(JSON.parse(line)) });
    const rpc = new FakeRpc(1_000, 2_000);
    const secret = "S" + "A".repeat(55);
    rpc.getHealth = async () => {
      throw new UpstreamError("unavailable", "getHealth", "node down, key " + secret);
    };
    const client = new PortClient(rpc, { networkPassphrase: Networks.TESTNET });
    const server = createPortServer(client, { publicBaseUrl: "https://port.example.com", logger });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    const account = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
    const response = await fetch(url + "/accounts/" + account + "/payments?cursor=now", { headers: { accept: "text/event-stream" } });
    expect(response.status).toBe(503);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      msg: "request failed",
      method: "GET",
      route: "/accounts/{id}/payments",
      status: 503,
      type: "https://stellar.org/horizon-errors/upstream_unavailable",
    });
    expect(JSON.stringify(lines)).not.toContain(secret);
    expect(JSON.stringify(lines)).not.toContain(account);

    // 4xx answers are the client's problem and are not logged.
    expect((await fetch(url + "/nowhere")).status).toBe(404);
    expect(lines).toHaveLength(1);
  });
});

describe("payment frames", () => {
  it("carry the same _links as the REST record, built from publicBaseUrl", async () => {
    const rpc = new FakeRpc(1_000, 2_000);
    const A = keypair(1).publicKey();
    const B = keypair(2).publicKey();
    rpc.addPaymentTransaction(1_010, 1, [{ from: A, to: B, stroops: 10_000_000n }]);
    rpc.addPaymentTransaction(1_020, 1, [{ from: A, to: B, stroops: 20_000_000n }]);
    const { url } = await serve({ publicBaseUrl: "https://port.example.com/horizon/" }, rpc);
    const rest = (await (await fetch(url + "/payments?order=asc&limit=2")).json()) as { _embedded: { records: Array<Record<string, any>> } };
    const [first, second] = rest._embedded.records;
    expect(second?._links.self.href).toBe("https://port.example.com/horizon/operations/" + second?.id);

    const stream = await new Promise<IncomingMessage>((resolve) =>
      httpGet(url + "/payments?cursor=" + first?.paging_token, { headers: { accept: "text/event-stream" } }, resolve),
    );
    cleanups.push(() => void stream.destroy());
    stream.setEncoding("utf8");
    let received = "";
    stream.on("data", (chunk: string) => (received += chunk));
    await until(() => received.includes("\n\n"), 5_000);
    const frame = received.split("\n\n")[0] as string;
    expect(frame.startsWith("id: " + second?.paging_token + "\nevent: payment\n")).toBe(true);
    const data = JSON.parse(frame.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
    expect(data).toEqual(second);
  });
});
