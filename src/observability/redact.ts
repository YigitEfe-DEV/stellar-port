/**
 * Secret redaction for logs. Removes values under sensitive keys and secret
 * looking strings anywhere in a value. Never throws; cycles and deep nesting
 * are cut instead of followed.
 */

export const REDACTED = "[REDACTED]";

/**
 * Keys whose value is always dropped. Compared lowercase with `-` and `_`
 * removed, so `Set-Cookie`, `api_key` and `apiKey` all match. Keys that merely
 * contain these words (`secretKey`, `seedPhrase`) match too.
 */
const SENSITIVE_KEY_PARTS = [
  "authorization",
  "cookie",
  "secret",
  "seed",
  "password",
  "passwd",
  "apikey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "bearer",
  "mnemonic",
];

/** A Stellar ed25519 secret seed in StrKey form: `S` and 55 base32 characters. */
const STELLAR_SECRET = /\bS[A-Z2-7]{55}\b/g;
/** `Bearer <token>` / `Basic <token>` anywhere in a string. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
/** Credentials in a URL: `scheme://user:pass@host`. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
/** Sensitive query parameters in a URL. */
const QUERY_SECRET = /([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|secret|password|auth)=)[^&#\s]*/gi;

const MAX_DEPTH = 8;

export function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[-_\s]/g, "");
  return SENSITIVE_KEY_PARTS.some((part) => normalised.includes(part));
}

export function redactString(value: string): string {
  return value
    .replace(STELLAR_SECRET, REDACTED)
    .replace(AUTH_SCHEME, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(QUERY_SECRET, `$1${REDACTED}`);
}

/** A JSON-safe, redacted copy of `value`. */
export function redact(value: unknown): unknown {
  try {
    return walk(value, 0, new WeakSet());
  } catch {
    return REDACTED;
  }
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (value === undefined) return undefined;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated]";
  seen.add(value);
  try {
    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: redactString(value.message) };
      if (value.stack) out["stack"] = redactString(value.stack);
      const cause = (value as { cause?: unknown }).cause;
      if (cause !== undefined) out["cause"] = walk(cause, depth + 1, seen);
      return out;
    }
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (value instanceof URL) return redactString(value.toString());
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, seen) ?? null);
    if (value instanceof Map) {
      return walk(Object.fromEntries([...value.entries()].map(([k, v]) => [String(k), v])), depth, seen);
    }
    if (isHeadersLike(value)) {
      const entries: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) entries[k] = v;
      return walk(entries, depth, seen);
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? REDACTED : walk(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function isHeadersLike(value: object): value is { entries(): IterableIterator<[string, string]> } {
  return typeof Headers !== "undefined" && value instanceof Headers;
}
