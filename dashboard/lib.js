// Pure helpers for the migration dashboard: schema validation, ordering and
// Prometheus text parsing. No DOM, no dependency; unit tested from vitest.
// Shapes follow src/contracts.ts. Unknown is never counted as success.

export const SCHEMAS = Object.freeze({
  parity: "stellar-port/parity@1",
  scan: "stellar-port/scan@1",
  readiness: "stellar-port/readiness@1",
  capabilities: "stellar-port/capabilities@1",
});

const KIND_BY_SCHEMA = new Map(Object.entries(SCHEMAS).map(([kind, schema]) => [schema, kind]));

const MISMATCH_CATEGORIES = [
  "incorrect_amount",
  "missing_record",
  "extra_record",
  "field_mismatch",
  "status_mismatch",
  "error_mismatch",
  "pagination_mismatch",
];
const CASE_ORDER = ["mismatched", "unknown", "equivalent"];
const SUPPORT_ORDER = ["unsupported", "unknown", "partial", "planned", "supported"];
const CHECK_ORDER = ["fail", "unknown", "pass"];

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isString = (v) => typeof v === "string";

/**
 * Validates a parsed JSON document against the known report schemas.
 * Returns `{ kind, errors, warnings }`; `kind` is null when the schema tag is
 * unknown. Errors make the document unusable; warnings are shown with it
 * (consistency checks the contract implies but does not state).
 */
export function validateReport(doc) {
  if (!isObject(doc)) return { kind: null, errors: ["not a JSON object"], warnings: [] };
  const kind = KIND_BY_SCHEMA.get(doc.schema) ?? null;
  if (!kind) {
    return { kind: null, warnings: [], errors: [`unknown schema tag ${JSON.stringify(doc.schema ?? null)}; expected one of ${Object.values(SCHEMAS).join(", ")}`] };
  }
  const errors = [];
  const warnings = [];
  const warn = (cond, msg) => {
    if (!cond) warnings.push(msg);
  };
  const need = (cond, msg) => {
    if (!cond) errors.push(msg);
  };
  if (kind === "parity") {
    for (const f of ["generatedAt", "network", "reference", "candidate"]) need(isString(doc[f]), `${f} must be a string`);
    need(isObject(doc.totals), "totals must be an object");
    if (isObject(doc.totals)) {
      for (const f of ["compared", "equivalent", "unknown", "mismatched", "financialMismatches"]) {
        need(isCount(doc.totals[f]), `totals.${f} must be a non-negative integer`);
      }
      const t = doc.totals;
      if ([t.compared, t.equivalent, t.unknown, t.mismatched].every(isCount)) {
        warn(t.equivalent + t.unknown + t.mismatched === t.compared, "totals do not add up: equivalent + unknown + mismatched != compared");
      }
      if (isCount(t.financialMismatches) && isCount(t.mismatched)) {
        warn(t.financialMismatches <= t.mismatched, "totals.financialMismatches exceeds totals.mismatched");
      }
    }
    need(Array.isArray(doc.mismatches), "mismatches must be an array");
    if (Array.isArray(doc.mismatches)) {
      doc.mismatches.forEach((m, i) => {
        if (!isObject(m)) return errors.push(`mismatches[${i}] must be an object`);
        need(MISMATCH_CATEGORIES.includes(m.category), `mismatches[${i}].category is not a known category`);
        for (const f of ["endpoint", "request", "pointer"]) need(isString(m[f]), `mismatches[${i}].${f} must be a string`);
        need(typeof m.financial === "boolean", `mismatches[${i}].financial must be a boolean`);
      });
    }
    // Optional fields added after v1 (Person 2): absent is fine, wrong type is not.
    for (const f of ["truncatedMismatches", "truncatedCases"]) {
      if (doc[f] !== undefined) need(isCount(doc[f]), `${f} must be a non-negative integer when present`);
    }
    if (doc.cases !== undefined) {
      need(Array.isArray(doc.cases), "cases must be an array when present");
      if (Array.isArray(doc.cases)) {
        doc.cases.forEach((c, i) => {
          if (!isObject(c)) return errors.push(`cases[${i}] must be an object`);
          for (const f of ["endpoint", "request"]) need(isString(c[f]), `cases[${i}].${f} must be a string`);
          need(CASE_ORDER.includes(c.outcome), `cases[${i}].outcome must be equivalent, mismatched or unknown`);
          if (c.reason !== undefined) need(isString(c.reason), `cases[${i}].reason must be a string when present`);
        });
        const t = doc.totals;
        // truncatedCases absent (not reported): checked as if complete, so a
        // silently capped list shows up as a warning.
        const dropped = isCount(doc.truncatedCases) ? doc.truncatedCases : 0;
        if (isObject(t) && dropped === 0 && doc.cases.every(isObject)) {
          const c = countBy(doc.cases, "outcome", CASE_ORDER);
          if (isCount(t.compared)) warn(doc.cases.length === t.compared, `${doc.cases.length} cases listed but totals.compared is ${t.compared}`);
          for (const outcome of CASE_ORDER) {
            if (isCount(t[outcome])) warn(c[outcome] === t[outcome], `${c[outcome]} ${outcome} cases listed but totals.${outcome} is ${t[outcome]}`);
          }
        }
      }
    }
  } else if (kind === "scan") {
    for (const f of ["generatedAt", "root"]) need(isString(doc[f]), `${f} must be a string`);
    need(isCount(doc.filesScanned), "filesScanned must be a non-negative integer");
    need(Array.isArray(doc.findings), "findings must be an array");
    if (Array.isArray(doc.findings)) {
      doc.findings.forEach((f, i) => {
        if (!isObject(f)) return errors.push(`findings[${i}] must be an object`);
        need(isString(f.file), `findings[${i}].file must be a string`);
        need(Number.isInteger(f.line), `findings[${i}].line must be an integer`);
        need(isString(f.usage), `findings[${i}].usage must be a string`);
        need(SUPPORT_ORDER.includes(f.support), `findings[${i}].support is not a known value`);
        if (f.column !== undefined) need(Number.isInteger(f.column) && f.column >= 1, `findings[${i}].column must be a positive integer when present`);
        if (f.matrix !== undefined) need(f.matrix === null || isString(f.matrix), `findings[${i}].matrix must be a string or null when present`);
      });
    }
  } else if (kind === "readiness") {
    need(isString(doc.generatedAt), "generatedAt must be a string");
    need(["ready", "blocked", "unknown"].includes(doc.verdict), "verdict must be ready, blocked or unknown");
    need(Array.isArray(doc.checks), "checks must be an array");
    if (Array.isArray(doc.checks)) {
      doc.checks.forEach((c, i) => {
        if (!isObject(c)) return errors.push(`checks[${i}] must be an object`);
        need(isString(c.id), `checks[${i}].id must be a string`);
        need(CHECK_ORDER.includes(c.status), `checks[${i}].status must be pass, fail or unknown`);
        need(isString(c.detail), `checks[${i}].detail must be a string`);
      });
    }
  } else if (kind === "capabilities") {
    need(isString(doc.probedAt), "probedAt must be a string");
    need(isObject(doc.network), "network must be an object");
    need(isObject(doc.rpc), "rpc must be an object");
    need(isObject(doc.methods), "methods must be an object");
    need(isObject(doc.ledgers), "ledgers must be an object");
    need(["verified", "unsupported", "unknown"].includes(doc.classicEvents), "classicEvents must be verified, unsupported or unknown");
  }
  if (kind === "parity" && Array.isArray(doc.mismatches) && isObject(doc.totals) && isCount(doc.totals.financialMismatches)) {
    const listed = doc.mismatches.filter((m) => isObject(m) && m.financial === true).length;
    warn(listed <= doc.totals.financialMismatches, `${listed} financial mismatches listed but totals.financialMismatches is ${doc.totals.financialMismatches}`);
  }
  return { kind, errors, warnings };
}

/** True when a document or its file name says it is sample data, not a real result. */
export function isSample(doc, fileName = "") {
  return (isObject(doc) && doc.sample === true) || /(^|[._-])sample([._-]|$)/i.test(fileName);
}

/** Financial mismatches first, then by severity of category, then endpoint. */
export function sortMismatches(list) {
  return [...list].sort((a, b) => {
    if (a.financial !== b.financial) return a.financial ? -1 : 1;
    const c = rank(MISMATCH_CATEGORIES, a.category) - rank(MISMATCH_CATEGORIES, b.category);
    if (c !== 0) return c;
    return String(a.endpoint).localeCompare(String(b.endpoint)) || String(a.request).localeCompare(String(b.request));
  });
}

/** Unsupported first, unknown next (never merged with supported). */
export function sortFindings(list) {
  return [...list].sort(
    (a, b) =>
      rank(SUPPORT_ORDER, a.support) - rank(SUPPORT_ORDER, b.support) ||
      String(a.file).localeCompare(String(b.file)) ||
      a.line - b.line ||
      (a.column ?? 0) - (b.column ?? 0),
  );
}

/** Mismatched first, then unknown (never merged with equivalent), then endpoint. */
export function sortCases(list) {
  return [...list].sort(
    (a, b) => rank(CASE_ORDER, a.outcome) - rank(CASE_ORDER, b.outcome) || String(a.endpoint).localeCompare(String(b.endpoint)) || String(a.request).localeCompare(String(b.request)),
  );
}

export function caseSummary(cases) {
  return countBy(cases, "outcome", CASE_ORDER);
}

/** `file:line`, or `file:line:column` when the finding has a column. */
export function findingLocation(f) {
  const base = `${f.file}:${f.line}`;
  return Number.isInteger(f.column) && f.column >= 1 ? `${base}:${f.column}` : base;
}

/**
 * Records a report did not keep because of the producer's cap. `null` when
 * the field is absent: not reported, which is not the same as 0.
 */
export function truncatedCount(doc, field) {
  return isObject(doc) && isCount(doc[field]) ? doc[field] : null;
}

/** A parity case taken from an SSE event (its request carries `#id=`). */
export function isSseCase(c) {
  return isObject(c) && isString(c.request) && c.request.includes("#id=");
}

/**
 * Unknown cases grouped by reason, largest group first. Cases without a
 * reason are grouped under `(no reason given)`. `sse` counts the SSE event
 * cases of each group.
 */
export function unknownByReason(cases) {
  const groups = new Map();
  for (const c of cases) {
    if (!isObject(c) || c.outcome !== "unknown") continue;
    const reason = isString(c.reason) && c.reason !== "" ? c.reason : "(no reason given)";
    const g = groups.get(reason) ?? { reason, count: 0, sse: 0 };
    g.count += 1;
    if (isSseCase(c)) g.sse += 1;
    groups.set(reason, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** Cases with the given outcome, or all of them for `all`. */
export function filterCases(cases, outcome) {
  return outcome === "all" ? [...cases] : cases.filter((c) => isObject(c) && c.outcome === outcome);
}

export function countBy(list, key, values) {
  const counts = Object.fromEntries(values.map((v) => [v, 0]));
  for (const item of list) {
    const v = item?.[key];
    if (v in counts) counts[v] += 1;
  }
  return counts;
}

export function scanSummary(findings) {
  return countBy(findings, "support", SUPPORT_ORDER);
}

export function checkSummary(checks) {
  return countBy(checks, "status", CHECK_ORDER);
}

export function sortChecks(checks) {
  return [...checks].sort((a, b) => rank(CHECK_ORDER, a.status) - rank(CHECK_ORDER, b.status) || String(a.id).localeCompare(String(b.id)));
}

function rank(order, value) {
  const i = order.indexOf(value);
  return i === -1 ? order.length : i;
}

/**
 * Parses Prometheus text exposition (0.0.4) into samples. Comments and
 * malformed lines are skipped; it never throws.
 */
export function parsePrometheus(text) {
  const samples = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)(\s+\S+)?$/.exec(line);
    if (!m) continue;
    const labels = {};
    if (m[3]) {
      const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;
      let lm;
      while ((lm = re.exec(m[3])) !== null) {
        labels[lm[1]] = lm[2].replace(/\\(["\\n])/g, (_s, c) => (c === "n" ? "\n" : c));
      }
    }
    const v = m[4];
    const value = v === "+Inf" ? Infinity : v === "-Inf" ? -Infinity : v === "NaN" ? NaN : Number(v);
    if (Number.isNaN(value) && v !== "NaN") continue;
    samples.push({ name: m[1], labels, value });
  }
  return samples;
}

/** Sums samples of `name` grouped by the given label names. */
export function sumBy(samples, name, labelNames) {
  const out = new Map();
  for (const s of samples) {
    if (s.name !== name) continue;
    const key = labelNames.map((l) => s.labels[l] ?? "").join("\u0000");
    out.set(key, (out.get(key) ?? 0) + s.value);
  }
  return [...out.entries()].map(([key, value]) => ({ labels: Object.fromEntries(key.split("\u0000").map((v, i) => [labelNames[i], v])), value }));
}
