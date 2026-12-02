/**
 * Canonical JSON for migration reports: object keys sorted, two-space indent,
 * trailing newline. Same report in, same bytes out (ADR-002 rule 8).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value), null, 2) + "\n";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** A clock that reports generation times; inject a fixed one for golden output. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();
