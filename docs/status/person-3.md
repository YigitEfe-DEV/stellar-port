# Person 3 — Operations status

**Source:** no Person 3 roadmap file was available. This backlog is derived
from roadmap 1 (section 1 "Kişi 3", section 5 handoff column). Replace it when
the real roadmap is added.

| Item | Status | Evidence / gap |
| --- | --- | --- |
| CI: Node 20/22 build and test | done | `.github/workflows/ci.yml` |
| CI: typecheck step, production `npm audit --audit-level=high` job, Docker build job (no push, offline smoke: `--version`, dashboard `--help`, uid 1000), `permissions: contents: read` | partial | `.github/workflows/ci.yml`; locally 2026-12-03: `npm audit --omit=dev --audit-level=high` 0 vulnerabilities, smoke commands pass under Podman. Not yet run on GitHub Actions |
| Dependabot: npm, github-actions, docker base image | done | `.github/dependabot.yml` (weekly) |
| CI: Node 20 actions deprecation warning | done | `actions/checkout@v6`, `actions/setup-node@v6` (both `runs.using: node24`) |
| Observability: Prometheus metrics implementing `PortMetrics` | partial | `src/observability/metrics.ts` (`createPrometheusMetrics`, text format 0.0.4, route/method caps with `other` overflow, never throws), `src/observability/logger.ts` + `redact.ts` (JSON logger, secret redaction); tests `test/observability-metrics.test.ts`, `test/observability-logger.test.ts`. Not wired: needs Person 1 to pass `metrics` in `PortOptions` and serve `GET /metrics` |
| Docker image and compose (Port + optional PostgreSQL) | partial | `Dockerfile` (multi-stage, `node:22.23.5-alpine3.24`, prod deps only, non-root `node`, tini, `HEALTHCHECK` on `GET /`), `.dockerignore`, `docker-compose.yml`. 2026-12-03: built with Podman 6.1.3 (Docker not installed), 234 MB; ran against testnet RPC with `--read-only --cap-drop ALL`: `GET /` 200, `/payments?limit=1&order=desc` 200, healthcheck healthy, stop in 0.3 s. Compose not run (no compose provider installed); its two services were reproduced with `podman run` on a shared network: dashboard proxied `http://port:3000` (404 until `/metrics` exists). No PostgreSQL: runtime has no DB yet |
| Migration dashboard (renders parity / scan / readiness / capabilities) | partial | `dashboard/` (no framework, no CDN, CSP `self`), `scripts/serve-dashboard.mjs` (127.0.0.1 default, traversal and symlink safe, fixed live proxy for `/port/capabilities` and `/metrics`); tests `test/dashboard-lib.test.ts`, `test/serve-dashboard.test.ts`. 2026-12-03 browser check (built-in browser): samples render with SAMPLE banner, financial mismatches first, unknown separate; dark + 375 px mobile no horizontal scroll; live metrics rendered from a local stub; live calls against real Port return 404 until Person 1 adds the routes. Only hand-written data is `dashboard/samples/*.sample.json` (`"sample": true`) |
| Control plane (config reference, feature flags) | open | |
| Deployment and operations docs, runbooks | open | |
