import type { HttpExchange } from "./compare.js";

/**
 * A captured response as written by scripts/capture-fixtures.mjs:
 * `{ request: { method, path }, status, body }`.
 */
export interface Capture extends HttpExchange {
  readonly request: { readonly method: string; readonly path: string };
}

/** True when a parsed JSON file has the capture shape. */
export function isCapture(value: unknown): value is Capture {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const request = v.request as Record<string, unknown> | undefined;
  return typeof v.status === "number" && "body" in v && !!request && typeof request.path === "string";
}

/**
 * Read a file given to the `parity` command: either a capture, or a bare JSON
 * body which is taken as a 200 response.
 */
export function exchangeOf(value: unknown): { exchange: HttpExchange; request?: string } {
  if (isCapture(value)) return { exchange: { status: value.status, body: value.body }, request: value.request.path };
  return { exchange: { status: 200, body: value } };
}
