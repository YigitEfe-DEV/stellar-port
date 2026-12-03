import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { registerMigrationCommands } from "../../src/migration/cli.js";
import { canonicalJson } from "../../src/migration/json.js";
import { collectSse, compareIds, compareSseStreams, runSseParity, SseParser, type SseCollection } from "../../src/migration/parity/index.js";

const clock = () => new Date("2026-12-03T00:00:00.000Z");
const ACCOUNT = "GBNHAAAQBK7WVZV5ISLBCLPVA4IWTKAHPHAHOPWNWLQKTQOU4XT5MXRS";
const PATH = "/accounts/" + ACCOUNT + "/payments";
// TOIDs above 2^53: ordering must not go through Number.
const IDS = ["25890283614195713", "25890283614195714", "25890283614199809", "25890287909163009", "25890287909163010", "25890292204130305"];

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
});

function payment(id: string, base: string, amount = "1.0000000") {
  return {
    _links: { self: { href: base + "/operations/" + id } },
    id,
    paging_token: id,
    type: "payment",
    from: ACCOUNT,
    to: ACCOUNT,
    asset_type: "native",
    amount,
  };
}

interface Connection {
  readonly method: string;
  readonly url: string;
  readonly lastEventId: string | undefined;
}

/** What one connection serves: frames, then close or keep the stream open. */
type Script = (connection: number, lastEventId: string | undefined) => { status?: number; frames: string[]; close: boolean };

async function sseServer(script: Script): Promise<{ url: string; connections: Connection[] }> {
  const connections: Connection[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const lastEventId = req.headers["last-event-id"] as string | undefined;
    const step = script(connections.length, lastEventId);
    connections.push({ method: req.method ?? "", url: req.url ?? "", lastEventId });
    if (step.status !== undefined && step.status !== 200) {
      res.writeHead(step.status, { "content-type": "application/problem+json" });
      res.end(JSON.stringify({ type: "https://stellar.org/horizon-errors/not_found", title: "Resource Missing", status: step.status }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of step.frames) res.write(frame);
    if (step.close) res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, connections };
}

const horizonOpen = 'retry: 1000\nevent: open\ndata: "hello"\n\n';
const horizonFrame = (id: string, base: string, amount?: string) => "id: " + id + "\ndata: " + JSON.stringify(payment(id, base, amount)) + "\n\n";
const portFrame = (id: string, base: string, amount?: string) => "id: " + id + "\nevent: payment\ndata: " + JSON.stringify(payment(id, base, amount)) + "\n\n";

/** Serve `ids` after the cursor / Last-Event-ID, then keep the stream open. */
function steady(ids: readonly string[], frame: (id: string) => string, open = ""): Script {
  return (_c, last) => ({ frames: [open, ...ids.filter((id) => last === undefined || compareIds(id, last) > 0).map(frame)], close: false });
}

const reference = () => sseServer(steady(IDS, (id) => horizonFrame(id, "https://horizon-testnet.stellar.org"), horizonOpen));

async function run(candidate: { url: string }, ref: { url: string }, maxEvents = 4) {
  return runSseParity(
    { reference: ref.url, candidate: candidate.url, path: PATH, cursor: "25890283614195712", maxEvents, timeoutMs: 5_000, reconnectDelayMs: 0 },
    { network: "testnet", clock },
  );
}

describe("SSE parser", () => {
  it("parses frames across chunk boundaries, CRLF, comments and multi-line data", () => {
    const p = new SseParser();
    const out = [
      ...p.push(": keepalive\r\nid: 1\r\nevent: pay"),
      ...p.push("ment\r\ndata: {\"a\":\r"),
      ...p.push("\ndata: 1}\r\n\r\nretry: 10\n\ndata: x\n\n"),
    ];
    expect(out).toEqual([
      { event: "payment", data: '{"a":\n1}', id: "1" },
      { event: "message", data: "x" },
    ]);
  });

  it("orders paging tokens above 2^53 exactly", () => {
    expect(compareIds("9007199254740993", "9007199254740992")).toBe(1);
    expect(compareIds("25890283614195713", "25890283614195713")).toBe(0);
  });
});

describe("SSE parity harness", () => {
  it("finds two identical streams equivalent, ignoring Horizon's open frame and link hosts", async () => {
    const ref = await reference();
    const cand = await sseServer(steady(IDS, (id) => portFrame(id, "http://127.0.0.1:8000")));
    const { report, candidate } = await run(cand, ref);
    expect(report.totals).toEqual({ compared: 5, equivalent: 5, unknown: 0, mismatched: 0, financialMismatches: 0 });
    expect(candidate.endedBy).toBe("max_events");
    expect(report.cases?.[0]).toEqual({ endpoint: "/accounts/{account_id}/payments", request: PATH + "?cursor=25890283614195712", outcome: "equivalent" });
    expect(report.reference).toBe(ref.url + PATH + "?cursor=25890283614195712 (sse)");
  });

  it("sends only GET with the same cursor to both sides", async () => {
    const ref = await reference();
    const cand = await sseServer(steady(IDS, (id) => portFrame(id, "")));
    await run(cand, ref);
    for (const side of [ref, cand]) {
      expect(side.connections.map((c) => [c.method, c.url])).toEqual([["GET", PATH + "?cursor=25890283614195712"]]);
    }
  });

  it("reconnects with Last-Event-ID after an early close and stays equivalent", async () => {
    const ref = await reference();
    const cand = await sseServer((connection, last) =>
      connection === 0
        ? { frames: IDS.slice(0, 2).map((id) => portFrame(id, "")), close: true }
        : { frames: IDS.filter((id) => compareIds(id, last as string) > 0).map((id) => portFrame(id, "")), close: false },
    );
    const { report, candidate } = await run(cand, ref);
    expect(cand.connections.map((c) => c.lastEventId)).toEqual([undefined, IDS[1]]);
    expect(candidate.connections).toBe(2);
    expect(report.totals).toMatchObject({ compared: 5, equivalent: 5, mismatched: 0 });
  });

  it("reports an event repeated after a reconnect as a duplicate extra_record", async () => {
    const ref = await reference();
    const cand = await sseServer((connection, last) =>
      connection === 0
        ? { frames: IDS.slice(0, 2).map((id) => portFrame(id, "")), close: true }
        : { frames: IDS.filter((id) => compareIds(id, last as string) >= 0).map((id) => portFrame(id, "")), close: false },
    );
    const { report } = await run(cand, ref, 5);
    const stream = report.mismatches.filter((m) => !m.request.includes("#"));
    expect(stream).toEqual([
      expect.objectContaining({ category: "extra_record", pointer: "/events/2", expected: "(absent)", actual: IDS[1], financial: true }),
    ]);
    expect(report.totals).toMatchObject({ mismatched: 1, financialMismatches: 1 });
  });

  it("reports a skipped event as a missing_record gap and events past the window as unknown", async () => {
    const ref = await reference();
    const cand = await sseServer(steady(IDS.filter((id) => id !== IDS[2]), (id) => portFrame(id, "")));
    const { report } = await run(cand, ref);
    expect(report.mismatches).toEqual([
      expect.objectContaining({ category: "missing_record", pointer: "/events/2", expected: IDS[2], actual: "(absent)", financial: true }),
    ]);
    // Reference stopped at IDS[3]; the candidate's IDS[4] was never asked of the reference.
    expect(report.cases?.filter((c) => c.outcome === "unknown")).toEqual([
      { endpoint: "/accounts/{account_id}/payments", request: PATH + "?cursor=25890283614195712#id=" + IDS[4], outcome: "unknown", reason: "outside compared window" },
    ]);
  });

  it("reports out-of-order events as pagination_mismatch", async () => {
    const ref = await reference();
    const swapped = [IDS[1], IDS[0], IDS[2], IDS[3]] as string[];
    const cand = await sseServer(() => ({ frames: swapped.map((id) => portFrame(id, "")), close: false }));
    const { report } = await run(cand, ref);
    expect(report.mismatches.map((m) => m.category)).toEqual(["pagination_mismatch"]);
  });

  it("compares event bodies with exact amounts", async () => {
    const ref = await reference();
    const cand = await sseServer(steady(IDS, (id) => portFrame(id, "", id === IDS[1] ? "1.0000001" : undefined)));
    const { report } = await run(cand, ref);
    expect(report.mismatches).toEqual([
      expect.objectContaining({
        category: "incorrect_amount",
        request: PATH + "?cursor=25890283614195712#id=" + IDS[1],
        pointer: "/amount",
        actual: { value: "1.0000001", stroops: "10000001" },
      }),
    ]);
  });

  it("is unknown, not equivalent, when neither stream delivers an event before the timeout", async () => {
    const ref = await sseServer(() => ({ frames: [horizonOpen], close: false }));
    const cand = await sseServer(() => ({ frames: [": open\n\n"], close: false }));
    const { report, reference: r } = await runSseParity(
      { reference: ref.url, candidate: cand.url, path: "/payments", maxEvents: 3, timeoutMs: 150 },
      { network: "testnet", clock },
    );
    expect(r.endedBy).toBe("timeout");
    expect(report.totals).toMatchObject({ compared: 1, unknown: 1, equivalent: 0 });
    expect(report.cases?.[0]?.reason).toBe("no events on either stream");
  });

  it("reports a candidate that refuses the stream as status_mismatch, a failing reference as unknown", async () => {
    const ref = await reference();
    const missing = await sseServer(() => ({ status: 404, frames: [], close: true }));
    expect((await run(missing, ref)).report.mismatches).toEqual([expect.objectContaining({ category: "status_mismatch", expected: 200, actual: 404 })]);
    const broken = await sseServer(() => ({ status: 500, frames: [], close: true }));
    const cand = await sseServer(steady(IDS, (id) => portFrame(id, "")));
    expect((await run(cand, broken)).report.cases).toEqual([expect.objectContaining({ outcome: "unknown", reason: "reference stream answered 500" })]);
  });

  it("stops reconnecting after the budget and records the error frame", async () => {
    const cand = await sseServer(() => ({ frames: ['event: error\ndata: {"status":503}\n\n'], close: true }));
    const result = await collectSse({ baseUrl: cand.url, path: "/payments", maxEvents: 3, timeoutMs: 5_000, maxReconnects: 2, reconnectDelayMs: 0 });
    expect(result).toMatchObject({ connections: 3, endedBy: "closed", records: [] });
    expect(result.errors).toHaveLength(3);
  });

  it("is deterministic for the same collections", () => {
    const side = (ids: string[]): SseCollection => ({
      request: "/payments",
      status: 200,
      records: ids.map((id) => ({ id, body: payment(id, ""), connection: 0 })),
      connections: 1,
      endedBy: "max_events",
      errors: [],
    });
    const a = compareSseStreams(side(["3", "1", "2"]), side(["1", "2", "2", "4"]));
    const b = compareSseStreams(side(["3", "1", "2"]), side(["1", "2", "2", "4"]));
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
});

describe("parity-sse command", () => {
  it("writes a canonical report and exits 1 on a gap", async () => {
    const ref = await reference();
    const cand = await sseServer(steady(IDS.filter((id) => id !== IDS[1]), (id) => portFrame(id, "")));
    const out: string[] = [];
    const err: string[] = [];
    let code = -1;
    const program = new Command().exitOverride();
    registerMigrationCommands(program, { stdout: (t) => out.push(t), stderr: (t) => err.push(t), setExitCode: (c) => (code = c) });
    await program.parseAsync(
      ["parity-sse", "--reference", ref.url, "--candidate", cand.url, "--path", PATH, "--cursor", "25890283614195712", "--max-events", "4", "--timeout", "5000", "--generated-at", "2026-12-03T00:00:00.000Z"],
      { from: "user" },
    );
    const report = JSON.parse(out.join(""));
    expect(code).toBe(1);
    expect(report).toMatchObject({ schema: "stellar-port/parity@1", generatedAt: "2026-12-03T00:00:00.000Z", totals: { financialMismatches: 1 } });
    expect(JSON.parse(err.join(""))).toMatchObject({ candidate: { status: 200, events: 4, endedBy: "max_events" } });
  });
});
