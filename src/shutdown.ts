import type { Server } from "node:http";
import type { Logger } from "./observability/logger.js";
import { sseStreamsOf } from "./sse.js";

/**
 * Graceful shutdown of a server built by createPortServer.
 *
 * Order: stop accepting connections, end every open event stream (clients
 * reconnect elsewhere with `Last-Event-ID`), let in-flight requests finish,
 * close keep-alive connections as soon as they are idle. After `timeoutMs`
 * the remaining connections are destroyed.
 */

/** Default drain budget, in milliseconds. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownResult {
  /** True when every connection closed before the timeout. */
  readonly drained: boolean;
  /** Event streams ended by the shutdown. */
  readonly streamsClosed: number;
  /** Time the drain took, in milliseconds. */
  readonly durationMs: number;
}

/** Drain `server` within `timeoutMs`. Never rejects. */
export async function shutdownServer(server: Server, timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<ShutdownResult> {
  const started = performance.now();
  const closed = new Promise<void>((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });
  const streamsClosed = sseStreamsOf(server)?.closeAll() ?? 0;
  // Keep-alive sockets go as soon as their current response is written.
  server.closeIdleConnections();
  const sweep = setInterval(() => server.closeIdleConnections(), 50);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const outcome = await Promise.race([closed.then(() => "drained" as const), timedOut]);
  clearInterval(sweep);
  clearTimeout(timer);
  if (outcome === "timeout") server.closeAllConnections();
  return { drained: outcome === "drained", streamsClosed, durationMs: performance.now() - started };
}

export interface SignalOptions {
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  /** Called with the exit code once the drain is over. Default `process.exit`. */
  readonly exit?: (code: number) => void;
  /** Extra work before the drain, e.g. stopping a background loop. */
  readonly beforeDrain?: () => void;
}

/**
 * On SIGTERM or SIGINT drain `server`, then exit 0 (also after a timeout: the
 * process was asked to stop and did). A second signal during the drain exits
 * 1 at once. Returns a function that removes the handlers.
 */
export function exitOnSignals(server: Server, options: SignalOptions = {}): () => void {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  let draining = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (draining) {
      options.logger?.warn("second signal, exiting without drain", { signal });
      exit(1);
      return;
    }
    draining = true;
    options.logger?.info("shutting down", { signal, timeout_ms: timeoutMs });
    options.beforeDrain?.();
    void shutdownServer(server, timeoutMs).then((result) => {
      const fields = { signal, streams_closed: result.streamsClosed, duration_ms: Math.round(result.durationMs) };
      if (result.drained) options.logger?.info("drained", fields);
      else options.logger?.warn("shutdown timeout, open connections destroyed", fields);
      exit(0);
    });
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return () => {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  };
}
