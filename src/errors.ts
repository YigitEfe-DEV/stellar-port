/**
 * Horizon-compatible problem documents.
 *
 * Type, title, status and detail are copied from Horizon responses captured on
 * testnet (test/fixtures/testnet/2026-12-01/horizon/error_*.json and the
 * before_history probe of 2026-12-02), so a client that switches on `type` or
 * reads `extras.invalid_field` keeps working.
 */

import { UpstreamError } from "./rpc.js";

const TYPE_BASE = "https://stellar.org/horizon-errors/";

export interface Problem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly extras?: Readonly<Record<string, string>>;
}

/** An error with the problem document the bridge answers with. */
export class PortError extends Error {
  readonly status: number;
  readonly problem: Problem;

  constructor(status: number, title: string, fields: { type?: string; detail?: string; extras?: Record<string, string> } = {}) {
    super(title);
    this.name = "PortError";
    this.status = status;
    this.problem = {
      type: TYPE_BASE + (fields.type ?? defaultType(status)),
      title,
      status,
      ...(fields.detail !== undefined ? { detail: fields.detail } : {}),
      ...(fields.extras !== undefined ? { extras: fields.extras } : {}),
    };
  }
}

function defaultType(status: number): string {
  switch (status) {
    case 400:
      return "bad_request";
    case 404:
      return "not_found";
    case 410:
      return "before_history";
    case 501:
      return "not_implemented";
    case 503:
      return "service_unavailable";
    default:
      return "server_error";
  }
}

export function badRequest(field: string, reason: string): PortError {
  return new PortError(400, "Bad Request", {
    detail: "The request you sent was invalid in some way.",
    extras: { invalid_field: field, reason },
  });
}

export function notFound(extras?: Record<string, string>): PortError {
  return new PortError(404, "Resource Missing", {
    ...(extras ? { extras } : {}),
    detail:
      "The resource at the url requested was not found.  This usually occurs for one of two reasons:  " +
      "The url requested is not valid, or no data in our database could be found with the parameters provided.",
  });
}

/** The request asks for ledgers older than the RPC retention window. */
export function beforeHistory(oldestLedger: number): PortError {
  return new PortError(410, "Data Requested Is Before Recorded History", {
    detail:
      "This horizon instance is configured to only track a portion of the stellar network's latest history. " +
      "This request is asking for results prior to the recorded history known to this horizon instance.",
    extras: { oldest_ledger: String(oldestLedger) },
  });
}

/**
 * Port extension, not a Horizon type: a Horizon route outside the Payments /
 * Wallet compatibility profile (docs/endpoint-matrix.md "Out of profile"), or
 * a write route (Port is read only). 501, like Horizon's `not_implemented`, so
 * a client never mistakes it for an empty result.
 */
export function unsupportedEndpoint(endpoint: string, reason = "outside the Port compatibility profile"): PortError {
  return new PortError(501, "Unsupported Endpoint", {
    type: "unsupported_endpoint",
    detail:
      "This endpoint is part of Horizon but not of the compatibility profile this Port instance serves. " +
      "See the endpoint matrix for the supported routes.",
    extras: { endpoint, reason },
  });
}

/**
 * Port extension, not a Horizon type: a page would hold a payment-like
 * operation whose Horizon record Port cannot build (no fixture-backed
 * mapping). 501 with the operation id; the page is never returned short.
 */
export function unsupportedRecord(operationId: string, reason: string): PortError {
  return new PortError(501, "Not Implemented", {
    type: "unsupported_record",
    detail: "The page holds an operation whose Horizon record Port cannot build yet.",
    extras: { operation_id: operationId, reason },
  });
}

/**
 * Port extension, not a Horizon type: the upstream Stellar RPC node could not
 * answer (timeout, unreachable, malformed answer, missing method). 503 with
 * the RPC method and the failure kind; the RPC error message is not echoed.
 */
export function upstreamUnavailable(method: string, reason: string): PortError {
  return new PortError(503, "Upstream Unavailable", {
    type: "upstream_unavailable",
    detail: "The Stellar RPC node behind this Port instance could not answer the request. Retry later.",
    extras: { upstream_method: method, reason },
  });
}

/**
 * An UpstreamError as the problem it means for the client: a pruned ledger is
 * Horizon's 410 `before_history`; a JSON-RPC error the node raised against
 * Port's own request is a 500 (Port's bug, not an outage); everything else is
 * 503 `upstream_unavailable`.
 */
export function problemOfUpstream(error: UpstreamError): PortError {
  if (error.kind === "pruned" && error.oldestLedger !== undefined) {
    return beforeHistory(error.oldestLedger);
  }
  if (error.kind === "rpc_error") {
    return new PortError(500, "Internal Server Error", {
      detail: "An error occurred while processing this request.",
      extras: { upstream_method: error.method, reason: "rpc_error" },
    });
  }
  return upstreamUnavailable(error.method, error.kind);
}

/** Turn anything thrown by a handler into a problem document. */
export function problemOf(error: unknown): Problem {
  if (error instanceof PortError) {
    return error.problem;
  }
  if (error instanceof UpstreamError) {
    return problemOfUpstream(error).problem;
  }
  return new PortError(500, "Internal Server Error", {
    detail: "An error occurred while processing this request.",
  }).problem;
}
