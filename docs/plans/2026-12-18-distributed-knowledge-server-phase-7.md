# Deployment (Docker / compose / Helm)

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 4

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Make the knowledge server deployable on-prem and in Kubernetes with high availability (decision D3 of the master plan).
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phase 4

## Scope (from master plan)

- `deploy/docker/Dockerfile`:
  - Multi-stage build, runs as non-root.
  - Contains the compiled `sentinal` binary, `@huggingface/transformers` and the baked default model chosen in Phase 9 (exact dtype), so nothing is downloaded at runtime.
  - Healthcheck on `/healthz`.
  - The binary loads `@huggingface/transformers` and the model from disk (`embeddings.ts`, `native-deps.ts` resolve them under `SENTINAL_HOME`). Set `SENTINAL_HOME` (or the model paths) to the baked locations and force offline model loading.
  - Load v3 with Phase 9's recipe: the self-contained `Bun.build` bundle with the throwing `sharp` stub, `deps/hf3` provisioned at build time, and `@huggingface/transformers` pinned at 3.8.1.
  - CI starts the image with **no network** and asserts that `/readyz` turns ready.
- `deploy/compose/`:
  - Two knowledge-server replicas, a `pgvector/pgvector` Postgres, and optional Caddy/Traefik TLS.
  - An example `.env`.
  - A local tokens-only example and an OIDC (Zitadel) example, including a two-namespace setup (`endpoint`, `hcd`).
- `deploy/helm/sentinal-knowledge/`:
  - A Deployment with at least 2 replicas and anti-affinity, plus a Service, Ingress, HPA and PDB.
  - A migration Job run as a pre-install/upgrade hook.
  - Secrets for the DB URL, tokens and OIDC client.
  - Liveness on `/healthz` and readiness on `/readyz`; an optional ServiceMonitor.
  - Values that document an external HA Postgres (CloudNativePG/RDS) and an optional bundled dev Postgres.
  - Declarative namespaces in values, with optional auto-assignment rules (project ids and origin patterns), applied by a post-install Job.
- CI:
  - Build a multi-arch (amd64/arm64) image on release.
  - Run `helm lint` and `helm template` checks.
  - Run a compose smoke test.
- Optional, deferrable to a follow-up: HPA, ServiceMonitor, a bundled TLS proxy.
- This phase uses the `sentinal knowledge-server` commands from Phases 2 and 4 (`serve`, `migrate`, `tokens`, `namespaces`) and does not change them.
- **Files (owned):** `deploy/**`, `.github/workflows/**`, `docs/knowledge-server-operations.md`.
- `docs/knowledge-server-operations.md`, an operator guide covering:
  - HA topology, backups (Postgres PITR), upgrades and sizing.
  - Namespaces: one server per org vs one namespace per org, with a complete sample of each (`knowledge.json` client config, server tokens/OIDC roles, Helm values), e.g. `endpoint` + `hcd` on one server vs two separate servers.
  - Zitadel setup: project, roles → scopes/namespaces, and service users for agents.

- **Carry-over from Phase 2:** document and default the HA topology with separate `--role api` and `--role embed` replicas (compose and Helm). A combined replica's search p99 rises about 10x while embedding.

- **Carry-over from Phase 4 plan approval:**
  - Schedule the recall canary as a Helm CronJob (and a compose example) running `sentinal knowledge-server canary`, which exits 1 below recall@10 0.95. Its gauges are on `/metrics`; add an alert rule example.
  - Link or merge `src/knowledge/server/HA.md` (Phase 4: measured p99 for combined vs split api/embed replicas) into `docs/knowledge-server-operations.md`.
  - `/metrics` binds to loopback by default (`METRICS=loopback|public|off`); configure the scrape path in Helm accordingly.

- **Carry-overs from Phase 4 (merged `deb942a`; see its Implementation Notes and `src/knowledge/server/HA.md`):**
  - **Binding (user decision 2026-12-18):** re-run the k6 load suite (`tests/load/run.sh`) against the compose stack on dedicated hardware, where Postgres, the replicas and k6 do not share CPUs, and record the numbers per SLO in `docs/knowledge-server-operations.md`. Phase 4's laptop run failed the search SLOs (1k p50, 10k p95, 100k p95). The targets stay unchanged, and the pruning fix is a separate deferred follow-up (see the master plan's "Deferred follow-ups").
  - Embed replica defaults: `EMBED_THREADS=0` and `EMBED_POLL_MS=100`; without them, embedding lag in the split topology missed its SLO.
  - Pod `terminationGracePeriodSeconds` must exceed `DRAIN_MS + 15 s` (the shutdown force-exit). Expose `WRITE_TIMEOUT_MS` (default 30 s).
  - Zitadel: PATs do not carry the resource-owner claim, so document a Zitadel Action that sets a `knowledge_tenant` claim (`OIDC_TENANT_CLAIM`). Also document the `OIDC_SUBJECT_GRANTS_FILE` fallback for tokens with no role claims.
  - The admin CLI (`sentinal knowledge-server namespaces|aliases|tokens …`) talks to Postgres directly as the app role, so the post-install Job needs no admin token.
