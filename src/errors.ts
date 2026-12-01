/**
 * Horizon-compatible problem documents.
 *
 * Type, title, status and detail are copied from Horizon responses captured on
 * testnet (test/fixtures/testnet/2026-12-01/horizon/error_*.json and the
 * before_history probe of 2026-12-02), so a client that switches on `type` or
 * reads `extras.invalid_field` keeps working.
 */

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

export function notFound(): PortError {
  return new PortError(404, "Resource Missing", {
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

/** Turn anything thrown by a handler into a problem document. */
export function problemOf(error: unknown): Problem {
  if (error instanceof PortError) {
    return error.problem;
  }
  return new PortError(500, "Internal Server Error", {
    detail: "An error occurred while processing this request.",
  }).problem;
}
