#!/usr/bin/env node
/**
 * Zero-dependency static server for the migration dashboard.
 *
 * Usage:
 *   node scripts/serve-dashboard.mjs [--host 127.0.0.1] [--port 8080]
 *     [--root dashboard] [--data dashboard/data] [--port-url http://127.0.0.1:3000]
 *
 * - Binds 127.0.0.1 unless told otherwise. GET and HEAD only.
 * - Serves files under --root; paths that resolve outside it (`..`, encoded
 *   separators, symlinks) are refused.
 * - `GET /data/index.json` lists the *.json files in --data; `GET /data/<name>.json`
 *   serves one of them.
 * - With --port-url, `GET /live/capabilities` and `GET /live/metrics` fetch
 *   `<port-url>/port/capabilities` and `<port-url>/metrics`, so the browser
 *   needs no CORS. The upstream is fixed by the operator, never by the request.
 */
import { createServer } from "node:http";
import { readdir, realpath, stat, readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const DATA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.json$/;
const LIVE = { "/live/capabilities": "/port/capabilities", "/live/metrics": "/metrics" };
const LIVE_MAX_BYTES = 4 * 1024 * 1024;
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
};

/** True when `child` is `parent` or inside it. Both must be absolute and normalised. */
export function isInside(parent, child) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Maps a request pathname to a file under `root`, or null when it is not
 * allowed. Does not touch the file system except through `realpath`.
 */
export async function resolveStatic(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const relative = decoded.endsWith("/") ? decoded + "index.html" : decoded;
  const candidate = resolve(root, "." + relative);
  if (!isInside(root, candidate)) return null;
  try {
    const real = await realpath(candidate);
    const realRoot = await realpath(root);
    if (!isInside(realRoot, real)) return null;
    const info = await stat(real);
    return info.isFile() ? real : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ root: string, dataDir?: string, portUrl?: string, fetchImpl?: typeof fetch }} options
 */
export function createDashboardServer(options) {
  const root = resolve(options.root);
  const dataDir = resolve(options.dataDir ?? join(root, "data"));
  const portUrl = options.portUrl ? new URL(options.portUrl) : null;
  if (portUrl && portUrl.protocol !== "http:" && portUrl.protocol !== "https:") {
    throw new Error("--port-url must be http or https");
  }
  const doFetch = options.fetchImpl ?? fetch;

  const send = (res, status, body, type = "text/plain; charset=utf-8", extra = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store", ...extra });
    res.end(res.req.method === "HEAD" ? undefined : body);
  };
  const sendJson = (res, status, value) => send(res, status, JSON.stringify(value), TYPES[".json"]);

  return createServer(async (req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, "method not allowed\n", undefined, { allow: "GET, HEAD" });
      }
      const url = new URL(req.url ?? "/", "http://dashboard.invalid");
      const path = url.pathname;

      if (path === "/data/index.json") {
        let files = [];
        try {
          files = (await readdir(dataDir, { withFileTypes: true }))
            .filter((d) => d.isFile() && DATA_NAME.test(d.name) && d.name !== "index.json")
            .map((d) => d.name)
            .sort();
        } catch {
          files = [];
        }
        return sendJson(res, 200, { files, live: portUrl !== null });
      }
      if (path.startsWith("/data/")) {
        let name;
        try {
          name = decodeURIComponent(path.slice("/data/".length));
        } catch {
          return send(res, 400, "bad path\n");
        }
        if (!DATA_NAME.test(name)) return send(res, 404, "not found\n");
        const file = await resolveStatic(dataDir, "/" + name);
        if (!file) return send(res, 404, "not found\n");
        return send(res, 200, await readFile(file), TYPES[".json"]);
      }
      if (path in LIVE) {
        if (!portUrl) return sendJson(res, 404, { error: "live status disabled; start with --port-url" });
        const target = new URL(LIVE[path], portUrl);
        let upstream;
        try {
          upstream = await doFetch(target, { signal: AbortSignal.timeout(5000), redirect: "error" });
        } catch (error) {
          return sendJson(res, 502, { error: `upstream unreachable: ${error instanceof Error ? error.message : String(error)}` });
        }
        const body = Buffer.from(await upstream.arrayBuffer());
        if (body.length > LIVE_MAX_BYTES) return sendJson(res, 502, { error: "upstream response too large" });
        const type = path === "/live/metrics" ? "text/plain; charset=utf-8" : TYPES[".json"];
        return send(res, upstream.status, body, type);
      }

      const file = await resolveStatic(root, path);
      if (!file) return send(res, 404, "not found\n");
      return send(res, 200, await readFile(file), TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
    } catch {
      if (!res.headersSent) send(res, 500, "internal error\n");
      else res.destroy();
    }
  });
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--host") opts.host = value();
    else if (arg === "--port") opts.port = Number.parseInt(value(), 10);
    else if (arg === "--root") opts.root = value();
    else if (arg === "--data") opts.dataDir = value();
    else if (arg === "--port-url") opts.portUrl = value();
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write("usage: serve-dashboard.mjs [--host 127.0.0.1] [--port 8080] [--root dir] [--data dir] [--port-url url]\n");
    process.exit(0);
  }
  const root = opts.root ?? fileURLToPath(new URL("../dashboard/", import.meta.url));
  const host = opts.host ?? "127.0.0.1";
  const port = Number.isInteger(opts.port) ? opts.port : 8080;
  const server = createDashboardServer({ root, dataDir: opts.dataDir, portUrl: opts.portUrl });
  server.listen(port, host, () => {
    process.stdout.write(`dashboard on http://${host}:${port}/${opts.portUrl ? ` (live from ${new URL(opts.portUrl).origin})` : ""}\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
