import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { ParityReport } from "../../contracts.js";
import { compareCase, type CaseResult, type CompareOptions, type HttpExchange } from "../parity/compare.js";
import { ParityAccumulator, type ReportMeta } from "../parity/report.js";

/**
 * Shadow Mode: a reverse proxy in front of the primary upstream (Horizon).
 *
 * Guarantees (tested in test/migration/shadow.test.ts):
 *
 * 1. The client always gets the primary's response, streamed through
 *    unchanged. The candidate (Port) never influences it: its errors, slowness
 *    and timeouts only produce `unknown` comparisons.
 * 2. Only GET and HEAD are mirrored. Every other method, `POST /transactions`
 *    in particular, is forwarded to the primary exactly once and never sent to
 *    the candidate. There are no retries anywhere, so a submission is never
 *    duplicated.
 * 3. Mirrored comparisons run asynchronously after the client response ended,
 *    through a bounded queue. When it is full the comparison is dropped and
 *    counted, the client is not slowed down.
 * 4. Logs never contain `Authorization`, `Proxy-Authorization`, `Cookie`,
 *    `Set-Cookie` or `X-Api-Key` values, and those headers are not mirrored to
 *    the candidate.
 * 5. SSE responses (`text/event-stream`) are proxied but not mirrored.
 */

export interface ShadowOptions {
  /** Primary upstream base URL, e.g. a Horizon testnet URL. */
  readonly primary: string;
  /** Candidate base URL (Port). */
  readonly candidate: string;
  readonly compare?: CompareOptions;
  /** Comparisons waiting or running at most; more are dropped. */
  readonly queueLimit?: number;
  /** Comparisons running at once. */
  readonly concurrency?: number;
  /** Candidate request timeout. */
  readonly candidateTimeoutMs?: number;
  /** Primary bodies above this size are proxied but not compared. */
  readonly maxBodyBytes?: number;
  /** Mismatch details kept in memory (totals stay exact). */
  readonly maxMismatches?: number;
  /** Case summaries kept in memory (totals stay exact). */
  readonly maxCases?: number;
  /** One line per proxied request, headers redacted. */
  readonly log?: (line: string) => void;
  /** Called with every finished comparison. Must not throw. */
  readonly onResult?: (result: CaseResult) => void;
}

/** Default queue bound: comparisons waiting or running. */
export const DEFAULT_QUEUE_LIMIT = 256;
/** Default number of concurrent candidate requests. */
export const DEFAULT_CONCURRENCY = 4;
/** Default candidate timeout in milliseconds. */
export const DEFAULT_CANDIDATE_TIMEOUT_MS = 10_000;
/** Default maximum primary body size that is compared (5 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

export interface ShadowStats {
  /** Requests forwarded to the primary (every request, exactly once). */
  forwarded: number;
  /** GET/HEAD requests whose comparison was queued. */
  mirrored: number;
  /** Requests never mirrored because of their method (POST, PUT, ...). */
  notMirroredMethod: number;
  /** GET requests not mirrored: event streams, oversize or failed primary responses. */
  notMirroredOther: number;
  /** Comparisons dropped because the queue was full. */
  dropped: number;
  /** Candidate requests that failed or timed out. */
  candidateErrors: number;
  /** Comparisons finished. */
  compared: number;
}

export interface ShadowProxy {
  readonly server: Server;
  readonly stats: Readonly<ShadowStats>;
  /** Resolve when no comparison is waiting or running. */
  drain(): Promise<void>;
  report(meta: Omit<ReportMeta, "candidate" | "reference"> & Partial<Pick<ReportMeta, "candidate" | "reference">>): ParityReport;
}

const MIRRORED_METHODS = new Set(["GET", "HEAD"]);
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const SECRET_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key"]);

/** Headers with secret values replaced, for logs. */
export function redactHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(headers).sort()) {
    const value = headers[key];
    if (value === undefined) continue;
    out[key] = SECRET_HEADERS.has(key.toLowerCase()) ? "[redacted]" : Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

interface Job {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly expected: HttpExchange;
}

export function createShadowProxy(options: ShadowOptions): ShadowProxy {
  const primary = new URL(options.primary);
  const candidate = new URL(options.candidate);
  const queueLimit = options.queueLimit ?? DEFAULT_QUEUE_LIMIT;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const timeoutMs = options.candidateTimeoutMs ?? DEFAULT_CANDIDATE_TIMEOUT_MS;
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log = options.log ?? (() => {});
  const accumulator = new ParityAccumulator(options.maxMismatches, options.maxCases);
  const stats: ShadowStats = { forwarded: 0, mirrored: 0, notMirroredMethod: 0, notMirroredOther: 0, dropped: 0, candidateErrors: 0, compared: 0 };
  const queue: Job[] = [];
  let running = 0;
  let waiters: Array<() => void> = [];

  const settle = () => {
    if (queue.length === 0 && running === 0) {
      const w = waiters;
      waiters = [];
      for (const resolve of w) resolve();
    }
  };

  const pump = () => {
    while (running < concurrency && queue.length > 0) {
      const job = queue.shift() as Job;
      running++;
      void runJob(job).finally(() => {
        running--;
        pump();
        settle();
      });
    }
  };

  const enqueue = (job: Job) => {
    if (queue.length + running >= queueLimit) {
      stats.dropped++;
      return;
    }
    stats.mirrored++;
    queue.push(job);
    pump();
  };

  const runJob = async (job: Job): Promise<void> => {
    let actual: HttpExchange | undefined;
    let reason: string | undefined;
    try {
      const response = await fetch(joinUrl(candidate, job.path), {
        method: job.method,
        headers: job.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = job.method === "HEAD" ? "" : await response.text();
      actual = { status: response.status, ...parseJson(text) };
    } catch (error) {
      stats.candidateErrors++;
      reason = "candidate error: " + (error instanceof Error ? error.name : "unknown");
    }
    const result = compareCase(
      {
        request: job.path,
        expected: job.expected,
        ...(actual ? { actual } : {}),
        ...(reason ? { unknownReason: reason } : {}),
        statusOnly: job.method === "HEAD",
      },
      options.compare ?? {},
    );
    stats.compared++;
    accumulator.add(result);
    try {
      options.onResult?.(result);
    } catch {
      // A faulty observer must not stop the queue; the result is already counted.
    }
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const path = req.url ?? "/";
    const mirror = MIRRORED_METHODS.has(method);
    stats.forwarded++;
    if (!mirror) stats.notMirroredMethod++;
    log(JSON.stringify({ event: "proxy", method, path, mirror, headers: redactHeaders(req.headers) }));

    const target = new URL(joinUrl(primary, path));
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_BY_HOP.has(key)) headers[key] = value;
    }
    headers.host = target.host;
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    // Forwarded once. No retry on any error, so a submission is never repeated.
    const upstream = send(target, { method, headers }, (up) => {
      const out: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(up.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(key)) out[key] = value;
      }
      res.writeHead(up.statusCode ?? 502, out);
      const stream = String(up.headers["content-type"] ?? "").includes("text/event-stream");
      const chunks: Buffer[] = [];
      let size = 0;
      let oversize = false;
      up.on("data", (chunk: Buffer) => {
        if (mirror && !stream && !oversize) {
          size += chunk.length;
          if (size > maxBody) {
            oversize = true;
            chunks.length = 0;
          } else chunks.push(chunk);
        }
        res.write(chunk);
      });
      up.on("end", () => {
        res.end();
        if (!mirror) return;
        if (stream || oversize) {
          stats.notMirroredOther++;
          return;
        }
        let body: Buffer;
        try {
          body = decode(Buffer.concat(chunks), String(up.headers["content-encoding"] ?? ""));
        } catch {
          stats.notMirroredOther++;
          return;
        }
        enqueue({
          method,
          path,
          headers: mirrorHeaders(req.headers),
          expected: { status: up.statusCode ?? 502, ...(method === "HEAD" ? {} : parseJson(body.toString("utf8"))) },
        });
      });
      up.on("error", () => res.destroy());
    });
    upstream.on("error", () => {
      if (mirror) stats.notMirroredOther++;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "content-type": "application/problem+json; charset=utf-8" });
      res.end(JSON.stringify({ type: "https://stellar.org/horizon-errors/bad_gateway", title: "Bad Gateway", status: 502 }));
    });
    req.pipe(upstream);
  };

  const server = createServer(handle);
  return {
    server,
    stats,
    drain: () =>
      new Promise<void>((resolve) => {
        waiters.push(resolve);
        settle();
      }),
    report: (meta) =>
      accumulator.report({
        reference: options.primary,
        candidate: options.candidate,
        ...meta,
      }),
  };
}

/** Headers sent to the candidate: no secrets, no hop-by-hop, plain encoding. */
function mirrorHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(key) || SECRET_HEADERS.has(key)) continue;
    if (key === "host" || key === "content-length" || key === "accept-encoding") continue;
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function joinUrl(base: URL, path: string): string {
  return base.origin + base.pathname.replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
}

function decode(body: Buffer, encoding: string): Buffer {
  switch (encoding.trim().toLowerCase()) {
    case "":
    case "identity":
      return body;
    case "gzip":
    case "x-gzip":
      return gunzipSync(body);
    case "deflate":
      return inflateSync(body);
    case "br":
      return brotliDecompressSync(body);
    default:
      throw new Error("unsupported content-encoding " + encoding);
  }
}

function parseJson(text: string): { body?: unknown } {
  if (text === "") return {};
  try {
    return { body: JSON.parse(text) as unknown };
  } catch {
    return {};
  }
}
