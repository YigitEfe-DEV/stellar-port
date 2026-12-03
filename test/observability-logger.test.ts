import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createLogger, isSensitiveKey, parseLogLevel, redact, redactString, REDACTED } from "../src/observability/index.js";

function capture(level?: "debug" | "info" | "warn" | "error") {
  const lines: string[] = [];
  const logger = createLogger({
    ...(level ? { level } : {}),
    write: (line) => lines.push(line),
    now: () => new Date("2026-12-02T00:00:00.000Z"),
  });
  return { logger, lines, records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe("redaction", () => {
  // Generated per run so no secret is ever committed.
  const secret = Keypair.random().secret();

  it("redacts sensitive keys whatever their case or separator", () => {
    for (const key of ["Authorization", "cookie", "Set-Cookie", "secret", "secretKey", "seed", "SEED_PHRASE", "api_key", "password"]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ["paging_token", "account_id", "network_passphrase", "route", "status"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it("redacts Stellar secret keys inside any string but keeps public keys", () => {
    const pub = Keypair.random().publicKey();
    expect(secret).toMatch(/^S[A-Z2-7]{55}$/);
    const out = redactString(`signer ${secret} for ${pub}`);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
    expect(out).toContain(pub);
  });

  it("redacts bearer tokens, URL credentials and secret query params", () => {
    expect(redactString("Bearer abc.def-ghi")).toBe(`Bearer ${REDACTED}`);
    expect(redactString("https://user:pw@rpc.example.com/x")).toBe(`https://${REDACTED}@rpc.example.com/x`);
    expect(redactString("https://rpc.example.com/?apiKey=xyz&limit=2")).toBe(`https://rpc.example.com/?apiKey=${REDACTED}&limit=2`);
  });

  it("walks nested objects, arrays, errors, bigint and cycles without throwing", () => {
    const cyclic: Record<string, unknown> = { name: "c" };
    cyclic["self"] = cyclic;
    const error = new Error("failed with " + secret);
    const out = redact({
      headers: { authorization: "Bearer x", accept: "application/json" },
      list: [{ seed: "abc" }, secret],
      amount: 10_000_000n,
      error,
      cyclic,
    }) as Record<string, any>;
    expect(out.headers.authorization).toBe(REDACTED);
    expect(out.headers.accept).toBe("application/json");
    expect(out.list[0].seed).toBe(REDACTED);
    expect(out.list[1]).toBe(REDACTED);
    expect(out.amount).toBe("10000000");
    expect(out.error.message).toBe("failed with " + REDACTED);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(out.cyclic.self).toBe("[Circular]");
  });
});

describe("createLogger", () => {
  const secret = Keypair.random().secret();

  it("writes one JSON object per line with time, level and msg", () => {
    const { logger, lines, records } = capture();
    logger.info("request", { route: "/payments", status: 200 });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith("\n")).toBe(true);
    expect(records()[0]).toEqual({
      time: "2026-12-02T00:00:00.000Z",
      level: "info",
      msg: "request",
      route: "/payments",
      status: 200,
    });
  });

  it("filters below the configured level", () => {
    const { logger, records } = capture("warn");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(records().map((r) => r["level"])).toEqual(["warn", "error"]);
  });

  it("redacts secrets in fields, message and child bindings", () => {
    const { logger, lines } = capture();
    logger
      .child({ cookie: "session=1" })
      .error("bad key " + secret, { headers: { Authorization: "Basic dXNlcjpwYXNz" }, secret: "x" });
    const text = lines.join("");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("session=1");
    expect(text).not.toContain("dXNlcjpwYXNz");
    const record = JSON.parse(text) as Record<string, any>;
    expect(record.cookie).toBe(REDACTED);
    expect(record.secret).toBe(REDACTED);
    expect(record.headers.Authorization).toBe(REDACTED);
  });

  it("never throws, even when the sink throws", () => {
    const logger = createLogger({ write: () => { throw new Error("disk full"); } });
    expect(() => logger.info("x", { a: 1 })).not.toThrow();
  });

  it("parses log levels with a fallback", () => {
    expect(parseLogLevel("DEBUG")).toBe("debug");
    expect(parseLogLevel("verbose")).toBe("info");
    expect(parseLogLevel(undefined, "warn")).toBe("warn");
  });
});
