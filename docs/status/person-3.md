# Person 3 — Operations status

**Source:** no Person 3 roadmap file was available. This backlog is derived
from roadmap 1 (section 1 "Kişi 3", section 5 handoff column). Replace it when
the real roadmap is added.

| Item | Status | Evidence / gap |
| --- | --- | --- |
| CI: Node 20/22 build and test | done | `.github/workflows/ci.yml` |
| CI: Node 20 actions deprecation warning | done | `actions/checkout@v6`, `actions/setup-node@v6` (both `runs.using: node24`) |
| Observability: Prometheus metrics implementing `PortMetrics` | partial | `src/observability/metrics.ts` (`createPrometheusMetrics`, text format 0.0.4, route/method caps with `other` overflow, never throws), `src/observability/logger.ts` + `redact.ts` (JSON logger, secret redaction); tests `test/observability-metrics.test.ts`, `test/observability-logger.test.ts`. Not wired: needs Person 1 to pass `metrics` in `PortOptions` and serve `GET /metrics` |
| Docker image and compose (Port + optional PostgreSQL) | open | |
| Migration dashboard (renders parity / scan / readiness / capabilities) | open | |
| Control plane (config reference, feature flags) | open | |
| Deployment and operations docs, runbooks | open | |
