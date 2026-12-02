import { redact, redactString } from "./redact.js";

/**
 * Structured JSON logger: one JSON object per line, secrets redacted (see
 * redact.ts). No dependency. Logging never throws.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** A logger whose lines all carry `fields`. */
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  /** Lowest level written. Default `info`. */
  readonly level?: LogLevel;
  /** Where lines go. Default `process.stderr`. Receives one line with a trailing `\n`. */
  readonly write?: (line: string) => void;
  /** Fields added to every line. */
  readonly base?: Record<string, unknown>;
  /** Clock, for tests. Default `() => new Date()`. */
  readonly now?: () => Date;
}

export function parseLogLevel(value: string | undefined, fallback: LogLevel = "info"): LogLevel {
  const lowered = value?.toLowerCase();
  return lowered === "debug" || lowered === "info" || lowered === "warn" || lowered === "error" ? lowered : fallback;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LEVELS[options.level ?? "info"];
  const write = options.write ?? ((line: string) => void process.stderr.write(line));
  const now = options.now ?? (() => new Date());

  const make = (base: Record<string, unknown>): Logger => {
    const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (LEVELS[level] < threshold) return;
      try {
        const merged = redact({ ...base, ...(fields ?? {}) }) as Record<string, unknown>;
        const record = { time: now().toISOString(), level, msg: redactString(String(msg)), ...merged };
        write(JSON.stringify(record) + "\n");
      } catch {
        try {
          write(JSON.stringify({ level: "error", msg: "log serialisation failed" }) + "\n");
        } catch {
          // a logger never throws
        }
      }
    };
    return {
      debug: (msg, fields) => emit("debug", msg, fields),
      info: (msg, fields) => emit("info", msg, fields),
      warn: (msg, fields) => emit("warn", msg, fields),
      error: (msg, fields) => emit("error", msg, fields),
      child: (fields) => make({ ...base, ...fields }),
    };
  };
  return make(options.base ?? {});
}
