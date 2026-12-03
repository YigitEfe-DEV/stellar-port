// Migration dashboard UI. Dependency free; every value from a report is
// inserted with textContent, never as HTML.
import {
  caseSummary,
  checkSummary,
  filterCases,
  findingLocation,
  isSseCase,
  isSample,
  parsePrometheus,
  scanSummary,
  sortCases,
  sortChecks,
  sortFindings,
  sortMismatches,
  sumBy,
  truncatedCount,
  unknownByReason,
  validateReport,
} from "./lib.js";

const $ = (id) => document.getElementById(id);
const state = { entries: [] };

/** Creates an element with optional class, text and children. */
function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = String(opts.text);
  if (opts.title) node.title = opts.title;
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
  for (const child of children) if (child) node.append(child);
  return node;
}

const badge = (text, tone) => el("span", { className: `badge ${tone}`, text });
const card = (label, n, tone = "") => el("div", { className: `card ${tone}` }, el("span", { className: "n", text: n }), el("span", { className: "l", text: label }));
const json = (v) => el("pre", { text: v === undefined ? "undefined" : JSON.stringify(v, null, 1) });

function table(headers, rows) {
  const thead = el("thead", {}, el("tr", {}, ...headers.map((h) => el("th", { text: h, attrs: { scope: "col" } }))));
  const tbody = el("tbody");
  for (const row of rows) tbody.append(row);
  return el("div", { className: "table-wrap" }, el("table", {}, thead, tbody));
}

function notes(list, kind) {
  if (!list || list.length === 0) return document.createDocumentFragment();
  return el("ul", { className: `notes ${kind}` }, ...list.map((t) => el("li", { text: t })));
}

function header(title, entry, extra) {
  const left = el("div", {}, el("h2", { text: title }), el("div", { className: "meta", text: `Source: ${entry.source}` }));
  const right = el("div", {});
  if (entry.sample) right.append(badge("SAMPLE, not a real result", "sample"), " ");
  if (extra) right.append(extra);
  return el("header", {}, left, right);
}

// ---------- renderers ----------

function renderParity(entry) {
  const d = entry.doc;
  const t = d.totals;
  const section = el("section", { className: "panel" });
  section.append(
    header("Parity report", entry, badge(t.financialMismatches > 0 ? "financial mismatches" : t.mismatched > 0 ? "mismatches" : t.unknown > 0 ? "has unknown" : "no mismatches", t.financialMismatches > 0 ? "bad" : t.mismatched > 0 ? "warn" : t.unknown > 0 ? "unknown" : "good")),
    el("p", { className: "meta", text: `Network ${d.network} · reference ${d.reference} · candidate ${d.candidate} · generated ${d.generatedAt}` }),
  );
  section.append(
    el(
      "div",
      { className: "cards" },
      card("financial mismatches", t.financialMismatches, t.financialMismatches > 0 ? "bad" : ""),
      card("mismatched", t.mismatched, t.mismatched > 0 ? "bad" : ""),
      card("unknown (not success)", t.unknown, "unknown"),
      card("equivalent", t.equivalent, "good"),
      card("compared", t.compared),
    ),
  );
  section.append(notes(entry.warnings, "warnings"));
  const sorted = sortMismatches(d.mismatches);
  const droppedMismatches = truncatedCount(d, "truncatedMismatches");
  section.append(el("h3", { text: `Mismatches (${sorted.length}${droppedMismatches > 0 ? ` listed, ${droppedMismatches} more not kept` : ""}), financial first` }));
  section.append(truncationNote(droppedMismatches, "mismatch"));
  if (sorted.length === 0) {
    section.append(el("p", { className: "muted", text: "No mismatch records in this report." }));
  } else {
    section.append(
      table(
        ["", "Category", "Endpoint", "Request", "Pointer", "Expected", "Actual"],
        sorted.map((m) =>
          el(
            "tr",
            { className: m.financial ? "financial" : "" },
            el("td", {}, m.financial ? badge("financial", "bad") : null),
            el("td", { text: m.category }),
            el("td", {}, el("code", { text: m.endpoint })),
            el("td", {}, el("code", { text: m.request })),
            el("td", {}, el("code", { text: m.pointer })),
            el("td", {}, json(m.expected)),
            el("td", {}, json(m.actual)),
          ),
        ),
      ),
    );
  }
  if (Array.isArray(d.cases)) section.append(...renderCases(d));
  return section;
}

/**
 * Truncation of a report list: a warning when records were dropped, a muted
 * note when the producer did not report it (absent is not 0).
 */
function truncationNote(count, what) {
  if (count === null) return el("p", { className: "muted", text: `Truncation of ${what} records not reported by the producer.` });
  if (count > 0) return notes([`${count} ${what} records were dropped by the producer's cap. Totals are exact; the list below is not complete.`], "warnings");
  return document.createDocumentFragment();
}

/** Per-case outcomes (optional `cases`, added after parity@1 v1). */
function renderCases(d) {
  const out = [];
  const cases = sortCases(d.cases);
  const s = caseSummary(cases);
  const dropped = truncatedCount(d, "truncatedCases");
  const sse = cases.filter(isSseCase).length;
  out.push(el("h3", { text: `Cases (${cases.length}${dropped > 0 ? ` listed, ${dropped} more not kept` : ""}): ${s.mismatched} mismatched, ${s.unknown} unknown, ${s.equivalent} equivalent${sse > 0 ? `; ${sse} SSE event cases` : ""}` }));
  out.push(truncationNote(dropped, "case"));
  if (cases.length === 0) {
    out.push(el("p", { className: "muted", text: "No case records in this report." }));
    return out;
  }

  const groups = unknownByReason(cases);
  if (groups.length > 0) {
    out.push(el("h3", { text: "Unknown cases by reason (not success)" }));
    out.push(
      table(
        ["Reason", "Cases", "SSE event cases"],
        groups.map((g) => el("tr", {}, el("td", { text: g.reason }), el("td", { className: "num", text: g.count }), el("td", { className: "num", text: g.sse }))),
      ),
    );
  }

  const tone = { mismatched: "bad", unknown: "unknown", equivalent: "good" };
  const rows = cases.map((c) => {
    const row = el(
      "tr",
      { attrs: { "data-outcome": c.outcome } },
      el("td", {}, badge(c.outcome, tone[c.outcome] ?? "unknown")),
      el("td", {}, el("code", { text: c.endpoint })),
      el("td", {}, el("code", { text: c.request }), isSseCase(c) ? el("span", {}, " ", badge("SSE event", "unknown")) : null),
      el("td", {}, c.reason ? el("span", { text: c.reason }) : el("span", { className: "muted", text: "-" })),
    );
    return row;
  });
  const status = el("span", { className: "muted", attrs: { "aria-live": "polite" } });
  const filters = el("div", { className: "filters", attrs: { role: "group", "aria-label": "Filter cases by outcome" } });
  const apply = (outcome) => {
    const shown = new Set(filterCases(cases, outcome));
    rows.forEach((row, i) => (row.hidden = !shown.has(cases[i])));
    for (const b of filters.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.outcome === outcome));
    status.textContent = `${shown.size} of ${cases.length} shown`;
  };
  for (const [outcome, label] of [["all", `all (${cases.length})`], ["mismatched", `mismatched (${s.mismatched})`], ["unknown", `unknown (${s.unknown})`], ["equivalent", `equivalent (${s.equivalent})`]]) {
    const button = el("button", { text: label, attrs: { type: "button", "data-outcome": outcome, "aria-pressed": "false" } });
    button.addEventListener("click", () => apply(outcome));
    filters.append(button, " ");
  }
  filters.append(status);
  out.push(filters, table(["Outcome", "Endpoint", "Request", "Reason"], rows));
  apply("all");
  return out;
}

function renderScan(entry) {
  const d = entry.doc;
  const s = scanSummary(d.findings);
  const section = el("section", { className: "panel" });
  section.append(
    header("Migration scan", entry),
    el("p", { className: "meta", text: `Root ${d.root} · ${d.filesScanned} files scanned · generated ${d.generatedAt}` }),
    el(
      "div",
      { className: "cards" },
      card("unsupported", s.unsupported, s.unsupported > 0 ? "bad" : ""),
      card("unknown (not success)", s.unknown, "unknown"),
      card("partial", s.partial),
      card("planned", s.planned),
      card("supported", s.supported, "good"),
      card("findings", d.findings.length),
    ),
  );
  section.append(notes(entry.warnings, "warnings"));
  const tone = { unsupported: "bad", unknown: "unknown", partial: "warn", planned: "warn", supported: "good" };
  if (d.findings.length > 0) {
    section.append(
      table(
        ["Support", "File", "Usage", "Endpoint", "RPC-native", "Matrix row"],
        sortFindings(d.findings).map((f) =>
          el(
            "tr",
            {},
            el("td", {}, badge(f.support, tone[f.support] ?? "unknown")),
            el("td", {}, el("code", { text: findingLocation(f) })),
            el("td", {}, el("code", { text: f.usage })),
            el("td", {}, f.endpoint ? el("code", { text: f.endpoint }) : el("span", { className: "muted", text: "unknown" })),
            el("td", {}, f.rpcNative ? el("code", { text: f.rpcNative }) : el("span", { className: "muted", text: "none" })),
            el("td", {}, f.matrix ? el("code", { text: f.matrix }) : el("span", { className: "muted", text: f.matrix === null ? "none" : "not reported" })),
          ),
        ),
      ),
    );
  }
  return section;
}

function renderReadiness(entry) {
  const d = entry.doc;
  const s = checkSummary(d.checks);
  const tone = { ready: "good", blocked: "bad", unknown: "unknown" }[d.verdict];
  const section = el("section", { className: "panel" });
  section.append(
    header("Exit readiness", entry, badge(`verdict: ${d.verdict}`, tone)),
    el("p", { className: "meta", text: `Generated ${d.generatedAt}` }),
    el("div", { className: "cards" }, card("fail", s.fail, s.fail > 0 ? "bad" : ""), card("unknown (not pass)", s.unknown, "unknown"), card("pass", s.pass, "good")),
  );
  section.append(notes(entry.warnings, "warnings"));
  const ctone = { fail: "bad", unknown: "unknown", pass: "good" };
  if (d.checks.length > 0) {
    section.append(
      table(
        ["Status", "Check", "Detail"],
        sortChecks(d.checks).map((c) => el("tr", {}, el("td", {}, badge(c.status, ctone[c.status])), el("td", {}, el("code", { text: c.id })), el("td", { text: c.detail }))),
      ),
    );
  }
  return section;
}

function renderCapabilities(entry) {
  const d = entry.doc;
  const section = el("section", { className: "panel" });
  const evTone = { verified: "good", unsupported: "bad", unknown: "unknown" }[d.classicEvents];
  section.append(
    header("Upstream capabilities", entry, badge(`CAP-67 events: ${d.classicEvents}`, evTone ?? "unknown")),
    el("p", { className: "meta", text: `Probed ${d.probedAt}` }),
    el(
      "div",
      { className: "cards" },
      card("network matches config", String(d.network.matchesConfig), d.network.matchesConfig === true ? "good" : d.network.matchesConfig === false ? "bad" : "unknown"),
      card("protocol", d.rpc.protocolVersion ?? "unknown", d.rpc.protocolVersion == null ? "unknown" : ""),
      card("oldest ledger", d.ledgers.oldest ?? "unknown", d.ledgers.oldest == null ? "unknown" : ""),
      card("latest ledger", d.ledgers.latest ?? "unknown", d.ledgers.latest == null ? "unknown" : ""),
    ),
    el("p", { className: "meta", text: `Passphrase: ${d.network.passphrase ?? "unknown"} · RPC version: ${d.rpc.version ?? "unknown"}` }),
  );
  const mtone = { available: "good", unavailable: "bad", unknown: "unknown" };
  const methods = Object.entries(d.methods).sort(([a], [b]) => a.localeCompare(b));
  section.append(table(["RPC method", "Observed"], methods.map(([name, v]) => el("tr", {}, el("td", {}, el("code", { text: name })), el("td", {}, badge(v, mtone[v] ?? "unknown"))))));
  return section;
}

function renderMetrics(entry) {
  const samples = parsePrometheus(entry.text);
  const section = el("section", { className: "panel" });
  section.append(header("Live metrics", entry));
  const requests = sumBy(samples, "stellar_port_http_requests_total", ["route", "code"]);
  const upstream = sumBy(samples, "stellar_port_upstream_requests_total", ["method", "outcome"]);
  if (requests.length === 0 && upstream.length === 0) {
    section.append(el("p", { className: "muted", text: `No stellar_port_* request samples yet (${samples.length} samples parsed). Counters start at process start.` }));
    return section;
  }
  const total = requests.reduce((n, r) => n + r.value, 0);
  const streams = samples.find((x) => x.name === "stellar_port_sse_open_streams");
  const errors5xx = requests.filter((r) => r.labels.code.startsWith("5")).reduce((n, r) => n + r.value, 0);
  const upTotal = upstream.reduce((n, r) => n + r.value, 0);
  const upBad = upstream.filter((r) => r.labels.outcome !== "ok").reduce((n, r) => n + r.value, 0);
  section.append(
    el("p", { className: "meta", text: "Counters since the Port process started; not rates." }),
    el("div", { className: "cards" }, card("requests", total), card("5xx responses", errors5xx, errors5xx > 0 ? "bad" : ""), card("RPC calls", upTotal), card("RPC errors + timeouts", upBad, upBad > 0 ? "bad" : ""), streams ? card("open event streams", streams.value) : null),
  );
  if (requests.length > 0) {
    section.append(el("h3", { text: "Requests by route and status" }));
    section.append(table(["Route", "Status", "Count"], requests.sort((a, b) => b.value - a.value).map((r) => el("tr", {}, el("td", {}, el("code", { text: r.labels.route })), el("td", { text: r.labels.code }), el("td", { className: "num", text: r.value })))));
  }
  if (upstream.length > 0) {
    section.append(el("h3", { text: "RPC calls by method and outcome" }));
    section.append(table(["Method", "Outcome", "Count"], upstream.sort((a, b) => b.value - a.value).map((r) => el("tr", {}, el("td", {}, el("code", { text: r.labels.method })), el("td", {}, badge(r.labels.outcome, r.labels.outcome === "ok" ? "good" : "bad")), el("td", { className: "num", text: r.value })))));
  }
  return section;
}

function renderInvalid(entry) {
  return el("section", { className: "panel" }, header("Rejected file", entry), notes(entry.errors, "errors"));
}

const RENDER = { parity: renderParity, scan: renderScan, readiness: renderReadiness, capabilities: renderCapabilities, metrics: renderMetrics };
const ORDER = { parity: 0, readiness: 1, scan: 2, capabilities: 3, metrics: 4 };

function render() {
  const main = $("reports");
  main.replaceChildren();
  const valid = state.entries.filter((e) => e.kind && e.errors.length === 0);
  const invalid = state.entries.filter((e) => !(e.kind && e.errors.length === 0));
  for (const e of valid.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
    try {
      main.append(RENDER[e.kind](e));
    } catch (err) {
      main.append(renderInvalid({ ...e, errors: [`could not render: ${err instanceof Error ? err.message : String(err)}`] }));
    }
  }
  for (const e of invalid) main.append(renderInvalid(e));
  if (state.entries.length === 0) main.append($("empty-tpl").content.cloneNode(true));
  $("sample-banner").hidden = !state.entries.some((e) => e.sample);
}

function log(text, tone = "") {
  const li = el("li", {}, tone ? badge(tone, tone === "error" ? "bad" : tone === "ok" ? "good" : "unknown") : null, " ", text);
  $("sources").prepend(li);
}

/** Adds a JSON document; a later file of the same source replaces the earlier. */
function addDocument(source, text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    state.entries.push({ source, kind: null, errors: [`not valid JSON: ${err instanceof Error ? err.message : String(err)}`], warnings: [] });
    log(`${source}: not valid JSON`, "error");
    return;
  }
  const { kind, errors, warnings } = validateReport(doc);
  state.entries = state.entries.filter((e) => e.source !== source);
  state.entries.push({ source, doc, kind, errors, warnings, sample: isSample(doc, source) });
  log(`${source}: ${kind ?? "rejected"}${errors.length ? ` (${errors.length} errors)` : ""}`, errors.length ? "error" : "ok");
}

async function loadFiles(fileList) {
  for (const file of fileList) {
    if (file.size > 20 * 1024 * 1024) {
      log(`${file.name}: larger than 20 MB, skipped`, "error");
      continue;
    }
    addDocument(file.name, await file.text());
  }
  render();
}

async function fetchText(url) {
  const res = await fetch(url, { cache: "no-store" });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
  return text;
}

async function loadDataDir() {
  let index;
  try {
    index = JSON.parse(await fetchText("data/index.json"));
  } catch (err) {
    log(`data/index.json unavailable (${err instanceof Error ? err.message : String(err)}). Serve with scripts/serve-dashboard.mjs or open files instead.`, "error");
    render();
    return;
  }
  const files = Array.isArray(index.files) ? index.files : [];
  if (files.length === 0) log("data/ holds no .json reports", "info");
  for (const name of files) {
    try {
      addDocument(`data/${name}`, await fetchText(`data/${encodeURIComponent(name)}`));
    } catch (err) {
      log(`data/${name}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  $("live").disabled = index.live !== true;
  $("live").title = index.live === true ? "" : "Start serve-dashboard.mjs with --port-url to enable";
  render();
}

async function loadLive() {
  try {
    addDocument("live /port/capabilities", await fetchText("live/capabilities"));
  } catch (err) {
    log(`live /port/capabilities: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  try {
    const text = await fetchText("live/metrics");
    state.entries = state.entries.filter((e) => e.source !== "live /metrics");
    state.entries.push({ source: "live /metrics", kind: "metrics", text, errors: [], warnings: [], sample: false });
    log("live /metrics: loaded", "ok");
  } catch (err) {
    log(`live /metrics: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
  render();
}

function setupTheme() {
  const modes = ["auto", "light", "dark"];
  let mode = "auto";
  try {
    mode = localStorage.getItem("sp-dashboard-theme") ?? "auto";
  } catch {
    // storage blocked: stay on auto
  }
  const apply = () => {
    if (mode === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = mode;
    $("theme").textContent = `Theme: ${mode}`;
  };
  $("theme").addEventListener("click", () => {
    mode = modes[(modes.indexOf(mode) + 1) % modes.length];
    try {
      localStorage.setItem("sp-dashboard-theme", mode);
    } catch {
      // ignore
    }
    apply();
  });
  apply();
}

setupTheme();
$("files").addEventListener("change", (e) => void loadFiles(e.target.files ?? []));
$("reload-data").addEventListener("click", () => void loadDataDir());
$("live").addEventListener("click", () => void loadLive());
$("clear").addEventListener("click", () => {
  state.entries = [];
  $("sources").replaceChildren();
  render();
});
render();
if (location.protocol !== "file:") void loadDataDir();
