import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Parity Engine is an independent oracle (src/contracts.ts): it must not
 * import the runtime transformation modules it checks. This test follows every
 * import of src/migration/parity/ transitively and allows only Node builtins,
 * the engine itself, src/migration/json.ts and the shared type contracts.
 */
const SRC = resolve(import.meta.dirname, "..", "..", "src");
const PARITY = join(SRC, "migration", "parity");
const ALLOWED_FILES = new Set(["migration/json.ts", "contracts.ts"]);
const FORBIDDEN = ["horizon.ts", "payments.ts", "paging.ts", "hal.ts", "amount.ts", "toid.ts", "server.ts", "rpc.ts", "accounts/"];

function importsOf(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specs: string[] = [];
  for (const m of source.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g)) specs.push(m[1] as string);
  for (const m of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1] as string);
  for (const m of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) specs.push(m[1] as string);
  return specs;
}

function closure(): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue = readdirSync(PARITY, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(PARITY, f));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    const specs = importsOf(file);
    seen.set(file, specs);
    for (const spec of specs) {
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec).replace(/\.js$/, ".ts"));
    }
  }
  return seen;
}

describe("parity engine import boundary", () => {
  it("imports no runtime transformation module, directly or transitively", () => {
    const files = closure();
    expect(files.size).toBeGreaterThan(3);
    const violations: string[] = [];
    for (const [file, specs] of files) {
      const rel = relative(SRC, file).split("\\").join("/");
      const inEngine = rel.startsWith("migration/parity/");
      if (!inEngine && !ALLOWED_FILES.has(rel)) violations.push(rel + " is reachable from the engine");
      if (FORBIDDEN.some((f) => rel === f || rel.startsWith(f))) violations.push(rel + " is forbidden");
      for (const spec of specs) {
        if (!spec.startsWith(".") && !spec.startsWith("node:")) violations.push(rel + " imports package " + spec);
      }
    }
    expect(violations).toEqual([]);
  });

  it("detects a forbidden import (self-test of the scanner)", () => {
    expect(importsOf(join(SRC, "server.ts"))).toContain("./hal.js");
  });
});
