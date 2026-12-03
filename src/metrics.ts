import type { PortMetrics } from "./contracts.js";
import { classifyUpstreamError, READ_METHODS, type RpcBackend } from "./rpc.js";

/**
 * Wiring of the `PortMetrics` hooks (src/contracts.ts; Person 3 implements
 * them). Labels are bounded: route templates, never raw paths, and the fixed
 * list of RPC methods.
 */

/** Call a hook; a broken implementation must never break a response. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // The contract says hooks never throw; this guards an implementation that does.
  }
}

/** Report a served request. */
export function observeRequest(metrics: PortMetrics | undefined, route: string, status: number, durationMs: number): void {
  if (metrics) safely(() => metrics.observeRequest(route, status, durationMs));
}

/**
 * Report every RPC call of a backend to `observeUpstream`. Duration covers the
 * whole call as the backend sees it, retries of the transport included; the
 * outcome is `timeout` when the call ended in an UpstreamError of kind timeout.
 */
export function instrumentBackend(backend: RpcBackend, metrics: PortMetrics): RpcBackend {
  const wrapped: Record<string, unknown> = {};
  for (const method of READ_METHODS) {
    const fn = (backend as unknown as Record<string, unknown>)[method];
    if (typeof fn !== "function") continue;
    wrapped[method] = async (...args: unknown[]) => {
      const started = performance.now();
      try {
        const value = await (fn as (...a: unknown[]) => Promise<unknown>).apply(backend, args);
        safely(() => metrics.observeUpstream(method, "ok", performance.now() - started));
        return value;
      } catch (error) {
        const outcome = classifyUpstreamError(method, error).kind === "timeout" ? "timeout" : "error";
        safely(() => metrics.observeUpstream(method, outcome, performance.now() - started));
        throw error;
      }
    };
  }
  return wrapped as unknown as RpcBackend;
}

/** Prometheus text exposition format 0.0.4. */
export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
