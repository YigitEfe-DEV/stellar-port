import type { ParityMismatch, ParityReport } from "../../contracts.js";
import { ABSENT, compareCase, endpointOf, type CaseResult, type CompareOptions } from "./compare.js";
import { buildParityReport, type ReportMeta } from "./report.js";

/**
 * SSE parity harness: read the same event stream (e.g. `/payments` or
 * `/accounts/{id}/payments`) from a reference (Horizon) and a candidate
 * (Port), from the same cursor, for a bounded number of events or time, and
 * compare them.
 *
 * Read only: every request is a GET with `Accept: text/event-stream`. When a
 * stream closes early the collector reconnects with `Last-Event-ID` (as an
 * EventSource does), at most `maxReconnects` times.
 *
 * Comparison (`compareSseStreams`), deterministic for the same collections:
 *
 * 1. Record frames are frames with an `id` and a JSON object `data`. Control
 *    frames (Horizon's `open`/`hello`, comments, `retry:`) are ignored. An
 *    `event: error` frame is recorded as a stream error.
 * 2. The stream case (request = the stream request) holds the structure:
 *    a candidate id seen twice is `extra_record` (duplicate); candidate ids
 *    not strictly ascending are `pagination_mismatch`; inside the compared
 *    window a reference id the candidate lacks is `missing_record` (gap), a
 *    candidate id the reference lacks is `extra_record`. Duplicates on the
 *    reference side are not a candidate fault: they are deduplicated.
 * 3. The compared window ends at the smaller of the two last ids, so a side
 *    that stopped earlier (count or time bound) is not blamed for events it
 *    was never asked to deliver. Ids beyond the window are `unknown` cases
 *    ("outside compared window"), never equivalent. When one side delivered
 *    nothing, the window is the other side's whole list.
 * 4. Every id on both sides is one event case (request = stream request +
 *    `#id=<id>`), compared with the Parity Engine (`compareCase`).
 * 5. A reference that did not answer 200, or a candidate stream that failed
 *    before any event, makes the stream case `unknown`.
 */

/** One server sent event frame. `event` defaults to `message`. */
export interface SseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

/** Incremental `text/event-stream` parser (WHATWG rules, minus `retry`). */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  private id: string | undefined;
  private hasData = false;

  /** Feed decoded text; returns the frames completed by it. */
  push(text: string): SseFrame[] {
    this.buffer += text;
    const out: SseFrame[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      // A lone `\r` at the end may be the first half of `\r\n`; wait for more.
      if (match[0] === "\r" && match.index === this.buffer.length - 1) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const frame = this.line(line);
      if (frame) out.push(frame);
    }
    return out;
  }

  private line(line: string): SseFrame | undefined {
    if (line === "") {
      if (!this.hasData) {
        this.reset();
        return undefined;
      }
      const frame: SseFrame = { event: this.event || "message", data: this.data.join("\n"), ...(this.id !== undefined ? { id: this.id } : {}) };
      this.reset();
      return frame;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") {
      this.data.push(value);
      this.hasData = true;
    } else if (field === "id" && !value.includes("\0")) this.id = value;
    return undefined;
  }

  private reset(): void {
    this.event = "";
    this.data = [];
    this.id = undefined;
    this.hasData = false;
  }
}

/** A record frame: it has an id and a JSON object body. */
export interface SseRecord {
  readonly id: string;
  readonly body: unknown;
  /** 0 for the first connection, 1 after the first reconnect, ... */
  readonly connection: number;
}

export type SseEnd = "max_events" | "timeout" | "closed" | "error";

export interface SseCollection {
  /** The stream request (path with query), without origin. */
  readonly request: string;
  /** HTTP status of the first connection; undefined when it never answered. */
  readonly status?: number;
  /** Record frames in arrival order, duplicates included. */
  readonly records: readonly SseRecord[];
  /** Connections opened (1 + reconnects). */
  readonly connections: number;
  readonly endedBy: SseEnd;
  /** Stream errors: `event: error` frames, non-200 reconnects, transport failures. */
  readonly errors: readonly string[];
}

export interface CollectSseOptions {
  /** Base URL, e.g. `https://horizon-testnet.stellar.org`. */
  readonly baseUrl: string;
  /** Stream path with optional query, e.g. `/accounts/G.../payments`. */
  readonly path: string;
  /** Start cursor, sent as the `cursor` query parameter. */
  readonly cursor?: string;
  /** Stop after this many record frames (duplicates included). */
  readonly maxEvents: number;
  /** Stop after this many milliseconds in total. */
  readonly timeoutMs: number;
  /** Reconnects after an early close. Default 3. */
  readonly maxReconnects?: number;
  /** Pause before a reconnect. Default 100 ms. */
  readonly reconnectDelayMs?: number;
}

/** Default reconnect budget of the collector. */
export const DEFAULT_SSE_RECONNECTS = 3;

/** The stream request: `path` plus `cursor=<cursor>` when given. */
export function sseRequest(path: string, cursor?: string): string {
  if (cursor === undefined) return path;
  return path + (path.includes("?") ? "&" : "?") + "cursor=" + encodeURIComponent(cursor);
}

/** Read one SSE stream with bounded count and time. GET only; never throws. */
export async function collectSse(options: CollectSseOptions): Promise<SseCollection> {
  const request = sseRequest(options.path, options.cursor);
  const url = options.baseUrl.replace(/\/$/, "") + request;
  const maxReconnects = options.maxReconnects ?? DEFAULT_SSE_RECONNECTS;
  const delay = options.reconnectDelayMs ?? 100;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
  const records: SseRecord[] = [];
  const errors: string[] = [];
  let status: number | undefined;
  let connections = 0;
  let lastId: string | undefined;
  let endedBy: SseEnd = "closed";

  try {
    for (;;) {
      const connection = connections++;
      const done = new AbortController();
      const signal = AbortSignal.any([deadline.signal, done.signal]);
      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: { accept: "text/event-stream", ...(lastId !== undefined ? { "last-event-id": lastId } : {}) },
          redirect: "manual",
          signal,
        });
      } catch (error) {
        if (deadline.signal.aborted) endedBy = "timeout";
        else {
          endedBy = "error";
          errors.push("connection " + connection + ": " + (error instanceof Error ? error.name : "unknown"));
        }
        break;
      }
      if (connection === 0) status = response.status;
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => {});
        if (connection > 0) errors.push("connection " + connection + ": status " + response.status);
        endedBy = "error";
        break;
      }
      const parser = new SseParser();
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      let full = false;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          for (const frame of parser.push(decoder.decode(chunk.value, { stream: true }))) {
            if (frame.event === "error") {
              errors.push("connection " + connection + ": error frame " + frame.data);
              continue;
            }
            if (frame.id === undefined) continue;
            const body = parseObject(frame.data);
            if (body === undefined) continue;
            lastId = frame.id;
            records.push({ id: frame.id, body, connection });
            if (records.length >= options.maxEvents) {
              full = true;
              break;
            }
          }
          if (full) break;
        }
      } catch (error) {
        if (!deadline.signal.aborted) errors.push("connection " + connection + ": " + (error instanceof Error ? error.name : "unknown"));
      } finally {
        done.abort();
        await reader.cancel().catch(() => {});
      }
      if (full) {
        endedBy = "max_events";
        break;
      }
      if (deadline.signal.aborted) {
        endedBy = "timeout";
        break;
      }
      if (connection >= maxReconnects) {
        endedBy = "closed";
        break;
      }
      await sleep(delay, deadline.signal);
      if (deadline.signal.aborted) {
        endedBy = "timeout";
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { request, ...(status !== undefined ? { status } : {}), records, connections, endedBy, errors };
}

/** Compare two collected streams. Pure and deterministic. */
export function compareSseStreams(reference: SseCollection, candidate: SseCollection, options: CompareOptions = {}): CaseResult[] {
  const request = reference.request;
  const endpoint = endpointOf(request);
  const results: CaseResult[] = [];
  const unknownStream = (reason: string): CaseResult[] => [{ endpoint, request, outcome: "unknown", mismatches: [], reason }];

  if (reference.status === undefined) return unknownStream("reference stream did not answer");
  if (reference.status !== 200) return unknownStream("reference stream answered " + reference.status);
  if (candidate.status === undefined) return unknownStream("candidate stream did not answer: " + (candidate.errors[0] ?? "no response"));
  if (candidate.status !== 200) {
    const m = mismatch("status_mismatch", endpoint, request, "", 200, candidate.status, false);
    return [{ endpoint, request, outcome: "mismatched", mismatches: [m] }];
  }

  const ref = dedupe(reference.records);
  const cand = dedupe(candidate.records);
  if (ref.unique.length === 0 && cand.unique.length === 0) return unknownStream("no events on either stream");

  const structure: ParityMismatch[] = [];
  for (const d of cand.duplicates) {
    structure.push(mismatch("extra_record", endpoint, request, "/events/" + d.index, ABSENT, d.id, true));
  }
  const order = cand.unique.map((r) => r.id);
  for (let i = 1; i < order.length; i++) {
    if (compareIds(order[i - 1] as string, order[i] as string) >= 0) {
      structure.push(mismatch("pagination_mismatch", endpoint, request, "/events", [...order].sort(compareIds), order, false));
      break;
    }
  }

  const refLast = maxId(ref.unique.map((r) => r.id));
  const candLast = maxId(order);
  const windowEnd = refLast === undefined ? candLast : candLast === undefined ? refLast : compareIds(refLast, candLast) <= 0 ? refLast : candLast;
  const inWindow = (id: string) => windowEnd !== undefined && compareIds(id, windowEnd) <= 0;
  const refById = new Map(ref.unique.map((r, i) => [r.id, { record: r, index: i }] as const));
  const candById = new Map(cand.unique.map((r, i) => [r.id, { record: r, index: i }] as const));

  for (const [id, { index }] of refById) {
    if (!candById.has(id) && inWindow(id)) structure.push(mismatch("missing_record", endpoint, request, "/events/" + index, id, ABSENT, true));
  }
  for (const [id, { index }] of candById) {
    if (!refById.has(id) && inWindow(id)) structure.push(mismatch("extra_record", endpoint, request, "/events/" + index, ABSENT, id, true));
  }
  structure.sort((a, b) => cmp(a.pointer, b.pointer) || cmp(a.category, b.category));
  results.push({ endpoint, request, outcome: structure.length === 0 ? "equivalent" : "mismatched", mismatches: structure });

  const ids = [...new Set([...refById.keys(), ...candById.keys()])].sort(compareIds);
  for (const id of ids) {
    const eventRequest = request + "#id=" + id;
    const e = refById.get(id);
    const a = candById.get(id);
    if (e && a) {
      results.push(compareCase({ request: eventRequest, endpoint, expected: { status: 200, body: e.record.body }, actual: { status: 200, body: a.record.body } }, options));
    } else if (!inWindow(id)) {
      results.push({ endpoint, request: eventRequest, outcome: "unknown", mismatches: [], reason: "outside compared window" });
    }
    // Inside the window and on one side only: already a missing/extra record of the stream case.
  }
  return results;
}

export interface SseParityOptions {
  readonly reference: string;
  readonly candidate: string;
  readonly path: string;
  readonly cursor?: string;
  readonly maxEvents: number;
  readonly timeoutMs: number;
  readonly maxReconnects?: number;
  readonly reconnectDelayMs?: number;
  readonly compare?: CompareOptions;
}

export interface SseParityRun {
  readonly report: ParityReport;
  readonly reference: SseCollection;
  readonly candidate: SseCollection;
}

/** Collect both streams concurrently and build a ParityReport. */
export async function runSseParity(options: SseParityOptions, meta: Pick<ReportMeta, "network" | "clock">): Promise<SseParityRun> {
  const common = {
    path: options.path,
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    maxEvents: options.maxEvents,
    timeoutMs: options.timeoutMs,
    ...(options.maxReconnects !== undefined ? { maxReconnects: options.maxReconnects } : {}),
    ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
  };
  const [reference, candidate] = await Promise.all([
    collectSse({ baseUrl: options.reference, ...common }),
    collectSse({ baseUrl: options.candidate, ...common }),
  ]);
  const results = compareSseStreams(reference, candidate, options.compare ?? {});
  const report = buildParityReport(results, {
    ...meta,
    reference: options.reference.replace(/\/$/, "") + reference.request + " (sse)",
    candidate: options.candidate.replace(/\/$/, "") + candidate.request + " (sse)",
  });
  return { report, reference, candidate };
}

/** Order of paging tokens: numerically when both are decimal (TOIDs exceed 2^53), else as text. */
export function compareIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return cmp(a, b);
}

function maxId(ids: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const id of ids) if (best === undefined || compareIds(id, best) > 0) best = id;
  return best;
}

function dedupe(records: readonly SseRecord[]): { unique: SseRecord[]; duplicates: Array<{ id: string; index: number }> } {
  const seen = new Set<string>();
  const unique: SseRecord[] = [];
  const duplicates: Array<{ id: string; index: number }> = [];
  records.forEach((r, index) => {
    if (seen.has(r.id)) duplicates.push({ id: r.id, index });
    else {
      seen.add(r.id);
      unique.push(r);
    }
  });
  return { unique, duplicates };
}

function mismatch(
  category: ParityMismatch["category"],
  endpoint: string,
  request: string,
  pointer: string,
  expected: unknown,
  actual: unknown,
  financial: boolean,
): ParityMismatch {
  return { category, endpoint, request, pointer, expected, actual, financial };
}

function parseObject(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
