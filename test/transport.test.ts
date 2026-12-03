import { describe, expect, it } from "vitest";
import { callUpstream, classifyUpstreamError, READ_METHODS, sdkRpcBackend, UpstreamError } from "../src/rpc.js";
import { answer, sdkServer } from "./support/sdk-server.js";

const noSleep = { sleep: async () => {} };
const never = () => new Promise<never>(() => {});

describe("callUpstream", () => {
  it("times out a call that never answers", async () => {
    const error = await callUpstream("getHealth", never, { timeoutMs: 20, retries: 0 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).kind).toBe("timeout");
  });

  it("retries a read that timed out, with doubling backoff, then succeeds", async () => {
    const delays: number[] = [];
    let calls = 0;
    const value = await callUpstream("getEvents", () => (++calls < 3 ? never() : Promise.resolve("ok")), {
      timeoutMs: 10,
      retries: 2,
      backoffMs: 100,
      sleep: async (ms) => void delays.push(ms),
    });
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it("stops after the bounded number of retries", async () => {
    let calls = 0;
    const error = await callUpstream(
      "getHealth",
      () => {
        calls++;
        return Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
      },
      { retries: 3, ...noSleep },
    ).catch((e: unknown) => e);
    expect((error as UpstreamError).kind).toBe("unavailable");
    expect(calls).toBe(4);
  });

  it("never retries a method that is not a known read", async () => {
    expect(READ_METHODS.has("sendTransaction")).toBe(false);
    let calls = 0;
    await callUpstream("sendTransaction", () => (calls++, never()), { timeoutMs: 5, retries: 5, ...noSleep }).catch(() => undefined);
    expect(calls).toBe(1);
  });

  it("does not retry a JSON-RPC error: the node answered", async () => {
    let calls = 0;
    const error = await callUpstream("getEvents", () => (calls++, Promise.reject({ code: -32602, message: "bad params" })), {
      retries: 3,
      ...noSleep,
    }).catch((e: unknown) => e);
    expect((error as UpstreamError).kind).toBe("rpc_error");
    expect((error as UpstreamError).code).toBe(-32602);
    expect(calls).toBe(1);
  });

  it("cancels a pending call and does not retry it", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = callUpstream("getHealth", () => (calls++, never()), { timeoutMs: 0, retries: 3, signal: controller.signal, ...noSleep });
    controller.abort();
    const error = await pending.catch((e: unknown) => e);
    expect((error as UpstreamError).kind).toBe("aborted");
    expect(calls).toBe(1);
    await expect(callUpstream("getHealth", async () => 1, { signal: controller.signal })).rejects.toMatchObject({ kind: "aborted" });
  });
});

describe("classifyUpstreamError", () => {
  it("classifies HTTP 503 and 429 as unavailable, other 4xx as an RPC error", () => {
    expect(classifyUpstreamError("getHealth", { response: { status: 503 } }).kind).toBe("unavailable");
    expect(classifyUpstreamError("getHealth", { response: { status: 429 } }).kind).toBe("unavailable");
    expect(classifyUpstreamError("getHealth", { response: { status: 400 } }).kind).toBe("rpc_error");
  });

  it("classifies -32601 as an unavailable method", () => {
    expect(classifyUpstreamError("getVersionInfo", { code: -32601, message: "method not found" }).kind).toBe("method_unavailable");
  });
});

describe("sdkRpcBackend", () => {
  it("reports a pruned ledger with the node's oldest ledger, without retrying (fixture getEvents_pruned)", async () => {
    let calls = 0;
    const backend = sdkRpcBackend(sdkServer({ getEvents: () => (calls++, answer("getEvents_pruned")) }), noSleep);
    const error = await backend.getEvents({ filters: [], startLedger: 5906248 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: "pruned", code: -32600, oldestLedger: 5907250, method: "getEvents" });
    expect(calls).toBe(1);
  });

  it("rejects a malformed answer instead of passing it on", async () => {
    const backend = sdkRpcBackend(
      sdkServer({ getHealth: async () => ({ status: "healthy" }), getTransaction: async () => ({ status: "MAYBE" }), getNetwork: async () => ({}) }),
      noSleep,
    );
    await expect(backend.getHealth()).rejects.toMatchObject({ kind: "malformed", method: "getHealth" });
    await expect(backend.getTransaction("00")).rejects.toMatchObject({ kind: "malformed", method: "getTransaction" });
    await expect(backend.getNetwork!()).rejects.toMatchObject({ kind: "malformed", method: "getNetwork" });
  });

  it("times out an SDK call and retries it", async () => {
    let calls = 0;
    const backend = sdkRpcBackend(sdkServer({ getHealth: () => (calls++ === 0 ? never() : answer("getHealth")) }), {
      timeoutMs: 20,
      retries: 1,
      ...noSleep,
    });
    expect(await backend.getHealth()).toMatchObject({ latestLedger: 6028207, oldestLedger: 5907248 });
    expect(calls).toBe(2);
  });

  it("reads getNetwork, getVersionInfo and getLatestLedger from the fixtures", async () => {
    const backend = sdkRpcBackend(sdkServer());
    expect(await backend.getNetwork!()).toEqual({ passphrase: "Test SDF Network ; September 2015", protocolVersion: 30 });
    expect(await backend.getVersionInfo!()).toEqual({
      version: "30.0.1-6b6ec60c8bde5a93984b6290065d3882d384b25d",
      protocolVersion: 30,
      captiveCoreVersion: "stellar-core 30.0.0 (0e49751aa9ddf892302cca02cea7f3f5d97df9f1)",
    });
    expect(await backend.getLatestLedger!()).toEqual({ sequence: 6028208, protocolVersion: 30, closeTime: "1796164686" });
  });
});
