# Knowledge server — operations guide

How to run the Sentinal knowledge server (shared memory, spec history and notifications for
agents) on Docker Compose or Kubernetes. Commands marked _example_ show the shape of a step on your
infrastructure; every other command here was run while this guide was written.

| Artifact      | Path                                                                          |
| ------------- | ----------------------------------------------------------------------------- |
| Image         | [`deploy/docker/Dockerfile`](../deploy/docker/Dockerfile)                     |
| Compose stack | [`deploy/compose/`](../deploy/compose/README.md)                              |
| Helm chart    | [`deploy/helm/sentinal-knowledge/`](../deploy/helm/sentinal-knowledge/README.md) |
| Load overlay  | [`deploy/compose/load/`](../deploy/compose/load/README.md)                    |
| CI            | [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)             |

## Architecture and topology

The server is stateless; all state is in PostgreSQL 15+ with pgvector. High availability is
Postgres failover plus several server replicas. One binary runs in one of three roles:

| Role                | Serves                                         | Runs embedding jobs |
| ------------------- | ---------------------------------------------- | ------------------- |
| `serve --role api`   | every HTTP route                               | no                  |
| `serve --role embed` | `/healthz`, `/readyz`, `/metrics` only         | yes (`FOR UPDATE SKIP LOCKED`) |
| `serve --role all`   | both (single-process setups)                   | yes                 |

**The default is the split topology**: two or more `api` replicas behind a load balancer and one
or more `embed` replicas. It keeps model inference off the HTTP tier and scales each tier on its
own. On one host it does not buy latency (both topologies compete for the same cores — see the
Phase 4 measurements and drain/rate-limit notes in [`HA.md`](../src/knowledge/server/HA.md)); its
value is on separate nodes. Any number of embed replicas is safe.

Embed replicas learn about new writes by polling (Bun's SQL client has no `LISTEN`), so a
embed replica runs with `EMBED_POLL_MS=100` and `EMBED_THREADS=2`, matching its 2-CPU request; both
the compose stack and the chart set these.

Probes: `/healthz` (liveness — the process is up), `/readyz` (readiness — database reachable and,
when the server embeds, the model loaded). `/metrics` binds to **loopback** by default
(`METRICS=loopback`), so nothing outside the container can read it until you choose `public`.

## Image

`deploy/docker/Dockerfile` compiles the `sentinal` binary, bakes the embedding model
(`Xenova/gte-small` q8) and runs offline (`MODEL_OFFLINE=true`): the server never downloads a
model at runtime. Runtime: `debian:trixie-slim`, uid 10001, read-only root filesystem compatible
(only `/tmp` must be writable), ≈ 300 MB, `linux/amd64` and `linux/arm64`.

```bash
docker build -f deploy/docker/Dockerfile -t sentinal-knowledge:local .
# Starts the image on an --internal network (no egress) and waits for /readyz:
deploy/scripts/image-offline-check.sh sentinal-knowledge:local
```

Release images are pushed to `ghcr.io/<owner>/sentinal-knowledge:<version>` by the release
workflow **only** when the repository variable `KNOWLEDGE_IMAGE_PUSH` is `true`; otherwise CI
builds and checks the image without publishing it.

## Database roles and setup

Two roles, one database:

| Role             | Used by                     | Rights                                                    |
| ---------------- | --------------------------- | --------------------------------------------------------- |
| owner (`sentinal_owner`) | `migrate` only      | owns the database and the schema                          |
| app (`sentinal_app`)     | servers, admin CLI, Jobs | `LOGIN NOSUPERUSER NOBYPASSRLS`; granted by `migrate` |

`CREATE EXTENSION vector` needs a superuser (or the managed service's equivalent) once. Row-level
security isolates tenants, so the app role must never bypass RLS. _Example_ for an external
server:

```sql
CREATE ROLE sentinal_owner LOGIN PASSWORD '…';
CREATE ROLE sentinal_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '…';
CREATE DATABASE sentinal OWNER sentinal_owner;
\connect sentinal
CREATE EXTENSION IF NOT EXISTS vector;
```

- **CloudNativePG**: a `Cluster` with a pgvector-enabled image, the owner as `bootstrap.initdb`
  owner, the app role as a managed role, and `postInitApplicationSQL` for the extension. Connect
  to the `-rw` Service.
- **Amazon RDS / Aurora PostgreSQL**: `CREATE EXTENSION vector` as the master user; the roles as
  above.

## Compose quick start

```bash
cd deploy/compose
cp .env.example .env            # set every change-me-* value
docker compose up -d --build --wait
docker compose run --rm tokens create --id agents --subject agents \
  --scope knowledge:write --namespace '*'      # prints the token once
curl -fsS http://127.0.0.1:8080/readyz
```

The stack: `postgres` (pgvector, no published port), `migrate` and `tokens-init` (one-shot), two
`api` replicas, one `embed` replica, Caddy (`lb`, routes `/v1`, `/healthz`, `/readyz`; returns 404
for `/metrics`), `namespaces` (one-shot), and on demand `canary`, `tokens` and `admin`. Overlays:
`compose.tls.yaml` (Caddy automatic HTTPS for `KNOWLEDGE_DOMAIN`) and `compose.oidc.yaml`.
`deploy/scripts/compose-smoke.sh` brings the whole stack up under a throwaway `phase7-smoke-*`
project, writes, waits for the embedding, searches, checks both api replicas and the namespaces,
runs the canary, and removes everything.

## Helm install

Production uses an external HA Postgres. Create the Secrets out of band (External Secrets, Sealed
Secrets, …) — the chart ships **no credentials** and refuses to render without them:

```bash
# example
kubectl create secret generic knowledge-db \
  --from-literal=database-url='postgres://sentinal_app:…@pg-rw:5432/sentinal' \
  --from-file=tokens.json=./tokens.json
kubectl create secret generic knowledge-migrate \
  --from-literal=migrate-database-url='postgres://sentinal_owner:…@pg-rw:5432/sentinal'
helm install knowledge deploy/helm/sentinal-knowledge \
  --set database.existingSecret=knowledge-db \
  --set migrate.existingSecret=knowledge-migrate \
  -f deploy/helm/sentinal-knowledge/examples/values-namespaces.yaml
```

What it renders: `-api` (≥ 2 replicas, node anti-affinity, PDB `minAvailable: 1`) and `-embed`
(PDB `maxUnavailable: 1`) Deployments, hardened (non-root, read-only root filesystem, all
capabilities dropped, no service-account token); a `wait-for-migrations` init container; the
migrate hook Job; the namespaces Job; Services; and optionally an Ingress (routes only `/v1`), HPAs,
the canary CronJob, a ServiceMonitor and a PrometheusRule. `examples/values-external-pg.yaml`
shows three api replicas spread across zones with cert-manager TLS.

**Bundled Postgres is for development only**: `--set postgresql.bundled.enabled=true` runs one
pgvector pod with generated passwords (kept across upgrades with `lookup`). No HA, no backups.

**HPA is off by default.** `api.autoscaling.enabled` / `embed.autoscaling.enabled` need
metrics-server (the resource metrics API). With the HPA on, the Deployment omits `replicas`.

## Secrets

| Secret key                         | Used for                                           |
| ---------------------------------- | -------------------------------------------------- |
| `database-url`                     | the app role's URL (servers, Jobs, init containers) |
| `migrate-database-url`             | the owner's URL (migrate hook only)                |
| `tokens.json`                      | static tokens (sha256 hashes only)                 |
| `oidc-introspection-client-secret` | OIDC introspection (opaque tokens / PATs)          |
| `subject-grants.json`              | `OIDC_SUBJECT_GRANTS_FILE` (below)                 |

The servers reload `tokens.json` every second; editing the Secret is enough (allow for the kubelet's
Secret sync delay). Inline values (`database.url`, `migrate.url`) are written into Secrets by the
chart; the owner URL lives in a hook Secret deleted as soon as the hooks succeed.

## Upgrades

1. Migrations run first: the `pre-install,pre-upgrade` hook Job runs `migrate` as the owner
   under a Postgres **advisory lock**, so concurrent runs serialize and a re-run is a no-op.
   Compose: the `migrate` one-shot runs before any server starts.
2. Every server pod waits in `wait-for-migrations` (`migrate --status` with the app role) until
   the schema is current.
3. Rolling update with `maxUnavailable: 0`. On SIGTERM a server stops accepting work, drains
   in-flight requests for `DRAIN_MS` (default 10 s) and force-exits `DRAIN_MS + 15 s` after the
   signal. `terminationGracePeriodSeconds` (default 40) must be **greater** than that —
   `helm template` fails otherwise; compose uses `stop_grace_period: 40s`.
4. A write still running after `WRITE_TIMEOUT_MS` (default 30 s) answers 503 `WRITE_TIMEOUT`;
   clients retry it with the same uid, and a write that did commit replays (200).

**Schema V3** (search corpus statistics) adds two columns to `projects` and backfills them in
the migration transaction. Writes to `observations` wait while it runs: 0.15 s for 111k rows on
the load-test Postgres (3 cores). Search answers stay the same throughout.

## Backups (point-in-time recovery)

The database is the only state. Back it up with WAL archiving so you can restore to a point in
time:

- **CloudNativePG**: `spec.backup.barmanObjectStore` (S3/GCS/Azure) plus a `ScheduledBackup`;
  restore with a new `Cluster` whose `bootstrap.recovery` names the backup and a
  `recoveryTarget.targetTime`.
- **RDS / Aurora**: automated backups with PITR (set the retention period); restore to a new
  instance and point `database-url` at it.
- **Compose**: `pg_basebackup` plus `archive_mode = on` / `archive_command` to a volume outside
  the stack; restore with `restore_command` and `recovery_target_time`. _Example_:
  `docker compose exec postgres pg_basebackup -U postgres -D /backup/base -Ft -z -X stream`.

Static tokens and Secrets are backed up with your secret store, not the database.

## Sizing

| Tier     | CPU                                  | Memory                | Notes                                            |
| -------- | ------------------------------------ | --------------------- | ------------------------------------------------ |
| api      | 0.5–2 cores per replica              | 512 Mi – 1 Gi         | query embedding (q8) runs here: CPU-bound        |
| embed    | 1+ cores (`EMBED_THREADS`, below)    | 768 Mi – 1.5 Gi       | add replicas for write bursts                    |
| Postgres | 2+ cores, fast disk                  | HNSW index in memory  | `shared_buffers` ≈ 25 % of RAM                   |

Keep `EMBED_THREADS` (Helm `embed.threads`, default 2) equal to the CPUs an embed replica gets
(Helm `embed.resources.requests.cpu`, default 2). `EMBED_THREADS=0` means every CPU the runtime can
see, which in a container is the whole node, not its CPU limit or cpuset; use it only for an embed
replica that owns its node — see the load results below. The same holds for api replicas, which
embed queries: on a shared node, give each one at most its share of the cores.

Each search holds **two** database connections at once (the vector and keyword halves run in
parallel), each with up to `SEARCH_WORK_MEM_MB` of `work_mem`. Size `DB_MAX` for twice the
concurrent searches per replica.

`SEARCH_WORK_MEM_MB` (default 8) is the Postgres `work_mem` for each search transaction only
(`0` keeps the server's default). 8 MB keeps the keyword-ranking sort of a 100k-row project in
memory; memory use is at most that per search connection, times a few sort nodes.

`PRUNE_MIN_ROWS` (default 30,000; `0` = off): from this project size, keyword search first
counts each query term's matches and, when some terms are very common, ranks only the rows that
match the rarer ones. It keeps a pruned list only when a bound proves the result is the same as
the full ranking, and otherwise runs the full ranking. `sentinal_search_prune_total{result}`
counts `hit` and `fallback`.

Connections: each replica opens up to `DB_MAX` (default 10). Keep
`(api replicas + embed replicas + Jobs) × DB_MAX` below Postgres `max_connections` (minus
superuser reserve), or put PgBouncer (transaction mode) in front. The chart's `server.dbMax` and
the compose `KNOWLEDGE_DB_MAX` set it. Per-principal rate limiting is per replica
(`RATE_PER_MIN`, default 600).

## Metrics and alerting

- `METRICS=loopback` (default): `/metrics` only on 127.0.0.1 inside the pod/container. Read it with
  `docker compose exec api curl -fsS http://127.0.0.1:7433/metrics`.
- Kubernetes with the Prometheus Operator: `metrics.serviceMonitor.enabled=true` switches the pods
  to `METRICS=public` (reachable in the cluster; the Ingress never routes `/metrics`) and renders a
  ServiceMonitor for the api and embed Services.
- `metrics.prometheusRule.enabled=true` renders a **PrometheusRule**: no api replica available, and
  — with `canary.enabled` — `SentinalKnowledgeRecallCanaryFailed` on a failed canary Job
  (kube-state-metrics). With `canary.inProcess.enabled` and a ServiceMonitor it adds gauge rules on
  `sentinal_recall_canary_pass` and staleness.
- **Recall canary**: `knowledge-server canary` compares HNSW against an exact scan for each
  `<tenant>/<projectId>` target and exits 1 below recall@10 0.95. Helm: the `-canary` CronJob
  (default every 6 h). Compose: `docker compose --profile canary run --rm canary` from cron, with
  `KNOWLEDGE_CANARY_TARGETS`. A failure means raising `EF_SEARCH` or reindexing.

Key histograms: `sentinal_search_stage_seconds{stage="embed"|"db"}`,
`sentinal_embedding_lag_seconds`, `sentinal_embed_queue_wait_seconds`.

## Namespaces

A tenant (the IdP organisation, or `default` with static tokens only) holds namespaces; each
project id is assigned to exactly one namespace. Assignment rules (explicit project ids and/or
origin globs) only ever apply to **unassigned** projects; an origin rule counts only when the
project id really is the hash of that origin.

Declarative namespaces are applied after every install/upgrade by the image's
`sentinal-apply-namespaces` (the Helm `-namespaces` Job, the compose `namespaces` one-shot), as the
app role — no admin token. One line per namespace:
`<tenant> <namespace> [--project <pid>]… [--origin <glob>]…`.

### One server per organisation

Each organisation runs its own server (own database, own tokens or IdP). Simplest isolation; a
user working for two organisations lists both servers in their `~/.sentinal/knowledge.json`, and
each server's `match` routes a repository to the right one:

```json
{
  "servers": [
    {
      "name": "acme",
      "url": "https://knowledge.acme.example.com",
      "tokenEnv": "ACME_KNOWLEDGE_TOKEN",
      "match": { "origins": ["github.com/acme/*"] }
    },
    {
      "name": "globex",
      "url": "https://knowledge.globex.example.com",
      "login": true,
      "match": { "origins": ["github.com/globex/*"] }
    }
  ]
}
```

### One namespace per organisation

One server, one namespace per organisation (or team). Grants decide who sees what; one token or
IdP role can span several namespaces. Helm values (the same shape as
`examples/values-namespaces.yaml`):

```yaml
namespaces:
  - tenant: default
    name: acme
    origins: ["github.com/acme/*"]
  - tenant: default
    name: globex
```

Clients need a single server entry; discovery (`POST /v1/locate`) finds each project's namespace:

```json
{
  "servers": [
    {
      "name": "shared",
      "url": "https://knowledge.example.com",
      "tokenEnv": "SENTINAL_KNOWLEDGE_TOKEN",
      "defaultNamespace": "acme"
    }
  ]
}
```

Tokens are scoped per namespace (_example_):
`sentinal knowledge-server tokens create --file tokens.json --id globex-ci --subject globex-ci --scope knowledge:write --namespace globex`.
Move or assign projects with the admin CLI (app role, `DATABASE_URL`; _example_):
`docker compose run --rm admin projects assign <projectId> globex` /
`… projects move <projectId> acme`; `… namespaces list` shows counts and rules.

## Zitadel (OIDC)

Run with `AUTH=oidc,tokens` (keep a static break-glass token): Helm
`examples/values-oidc-zitadel.yaml`, compose `compose.oidc.yaml`.

1. **Project** `knowledge` with "assert roles on authentication" enabled. Its id is the
   `OIDC_AUDIENCE`.
2. **Roles** `knowledge:<namespace>:<action>` (action `read`, `write` or `admin`; namespace `*`
   for all), e.g. `knowledge:acme:write`, `knowledge:globex:read`. Global roles `knowledge:read`
   / `knowledge:write` / `knowledge:admin` apply to the namespaces in `OIDC_NAMESPACES_CLAIM`.
   Roles granted by another organisation never apply in the user's own tenant.
3. **Action for the tenant claim.** A personal access token's introspection carries no
   resource-owner claim (measured on Zitadel), and reserved `urn:zitadel:iam` claims cannot be set
   by an Action. Add an Action to the _Complement Token_ flow on both _Pre Userinfo creation_ and
   _Pre access token creation_, and run with `OIDC_TENANT_CLAIM=knowledge_tenant`:

   ```js
   function knowledgeTenant(ctx, api) {
     var u = ctx.v1.getUser();
     if (u) api.v1.claims.setClaim("knowledge_tenant", u.resourceOwner);
   }
   ```

4. **Introspection**: an API application (basic auth) in the project; its client id/secret are
   `OIDC_INTROSPECTION_CLIENT_ID` / `_SECRET` (needed for opaque tokens such as PATs).
5. **Service users + personal access tokens** for agents and CI: grant the service user the
   roles, create a PAT, and give it to the agent as `SENTINAL_KNOWLEDGE_TOKEN`. Humans sign in
   with `sentinal knowledge login [--route <server>]` (OAuth device flow) against a `knowledge.json`
   server entry with `login: true` and `oidc: { issuer, clientId }` — see the
   [client guide](knowledge-server.md#humans-knowledge-login).
6. **Fallback** when a token carries no roles (e.g. role assertion turned off):
   `OIDC_SUBJECT_GRANTS_FILE` maps a subject to grants, consulted only when the claims grant
   nothing, and only for its own tenant (Helm `auth.oidc.subjectGrants`):

   ```json
   {
     "version": 1,
     "subjects": {
       "<service-user-id>": {
         "tenant": "<org-id>",
         "scopes": ["knowledge:read", "knowledge:write"],
         "namespaces": ["acme"],
         "projects": "*"
       }
     }
   }
   ```

`tests/load/zitadel/bootstrap.sh` automates steps 1–5 against a throwaway Zitadel.

## Google (OIDC)

Google Workspace accounts can sign in with `sentinal knowledge login`. Google's access tokens are
opaque and Google offers no introspection, so clients send the **id_token** (`oidc.bearer:
"id_token"`, see the [client guide](knowledge-server.md#humans-knowledge-login)), which the
server verifies as a JWT. Google id_tokens carry no roles: every grant comes from the subject
grants file.

1. **Client.** In the Google Cloud console create an OAuth client of type _TVs and Limited Input
   devices_. Give users its client id and secret (the secret through a file or environment
   variable, never in a repository). Google itself treats this secret as not confidential.
2. **Server environment** (alongside `AUTH=oidc,tokens`):

   ```bash
   OIDC_ISSUER=https://accounts.google.com
   OIDC_ISSUER_ALIASES=accounts.google.com   # Google documents both iss forms
   OIDC_AUDIENCE=<client-id>.apps.googleusercontent.com
   OIDC_TENANT_CLAIM=hd                       # the Workspace domain
   OIDC_SUBJECT_GRANTS_FILE=/etc/sentinal/subject-grants.json
   ```

3. **Grants.** Map each Google subject (the numeric `sub`) to its grants, with `tenant` = the
   Workspace domain:

   ```json
   {
     "version": 1,
     "subjects": {
       "<google-sub>": {
         "tenant": "example.com",
         "scopes": ["knowledge:read", "knowledge:write"],
         "namespaces": ["acme"],
         "projects": "*"
       }
     }
   }
   ```

- ⚠️ **Any Workspace account can authenticate**, from any domain: the client secret is not
  confidential and the server has no tenant allow-list. The grants file is the only gate. A
  subject without an entry is authenticated but sees nothing: every project answers
  `404 PROJECT_NOT_FOUND` and it cannot write.
- Personal Google accounts have no `hd` claim and are refused.
- This setup has not been tested against Google, only against a simulated provider. Unverified:
  whether Google's refresh returns a new id_token (if not, users log in again about hourly),
  which `iss` form device-flow id_tokens carry (hence the alias), and whether `hd` is present with
  scope `openid email`.

## Load results (one machine per tier, 2026-12-19)

`deploy/compose/load/run-multihost.sh`: the same suite, seed and targets on **separate machines
on one LAN** (sub-millisecond, 10–40 Gb/s), code as of the search-pruning release:

- **Postgres:** a 16-core / 32-thread Threadripper PRO host, on 14 cores (default
  `postgres` settings).
- **Load generator:** k6 on the remaining 2 cores of that host.
- **API node:** 2 api replicas + Caddy, later `--role all` alone, on an 8-thread Xeon E3.
- **Embed node:** the embed replica (`EMBED_THREADS=0`, every core) on another 8-thread Xeon E3.

| SLO (target)                                        | Measured                                              | Verdict          |
| --------------------------------------------------- | ----------------------------------------------------- | ---------------- |
| Query embedding (warm, cache miss) — p95 ≤ 15 ms     | mixed phases 9.2–9.9 ms; search phase 19.9 ms         | FAIL (search)    |
| Search, project ≤ 10k rows — p50 ≤ 30 ms, p95 ≤ 80 ms | 1k: p50 21.6 / p95 28.6 ms; 10k: p50 54.4 / p95 65.6 ms | FAIL (10k p50) |
| Search, 100k-row project — p95 ≤ 150 ms               | p95 141.6 ms (p50 112, p99 374)                        | PASS             |
| Session context — p95 ≤ 200 ms                       | p95 40.5 ms                                           | PASS             |
| Session context, 304 — p95 ≤ 20 ms                   | p95 3.6 ms                                            | PASS             |
| Write ack — p95 ≤ 50 ms                              | search+write burst: split 6.7 ms, combined 11.7 ms    | PASS             |
| Embedding lag — p95 ≤ 2 s                             | split 236 ms, combined 47.5 ms                        | PASS             |

No request failed or was dropped in any phase. Pruning kept the pruned keyword list for 1,016 of
1,055 searches of the 100k project.

- **The single-host misses were mostly the shared host.** With Postgres on its own machine, 100k
  search meets its target and embedding lag in the split topology falls from ~28 s to 236 ms:
  that lag was CPU contention, not the embed design.
- **10k p50 is the remaining search miss** (54 vs 30 ms; server db stage p50 40 ms in the search
  phase). That is full-text matching and scoring below the pruning threshold.
- **Query-embedding p95 misses in the search phase only** (19.9 ms): two api replicas share an
  8-thread node with Caddy while searching at 20/s. An api node with more cores, or one replica
  per node, is the likely fix; not measured. **Update 2026-12-20:** both runs used
  `EMBED_THREADS=0` per replica; capped at half the node's cores it passes (next section).

## Load results (parallel search halves, 2026-12-20)

Same machines and cpusets as the 2026-12-19 run (one machine per tier). The search halves run in
parallel, and each api replica gets `EMBED_THREADS` = half the API node's cores (4).
"Before" is a same-day run of the earlier code with every core per replica.

| SLO (target)                                       | Before | After    | Verdict |
| -------------------------------------------------- | ------ | -------- | ------- |
| Search 1k p50 (30 ms)                              | 21.5   | 19.8     | PASS    |
| Search 10k p50 (40 ms¹) / p95 (80 ms)              | 50.6 / 61.0 | 37.3 / 44.5 | PASS / PASS |
| Search 100k p95 (150 ms)                           | 139.8  | 129.7    | PASS    |
| Query embedding p95, search phase (15 ms)          | 20.1   | 9.4      | PASS    |
| Write ack p95 (50 ms), split / combined            | 7.0 / 11.7 | 6.3 / 11.6 | PASS |
| Embedding lag p95 (2 s), split                     | —      | 236 ms   | PASS    |

With **1 thread** per replica, query-embedding p95 was 15.7 ms (search) and 20.2 ms (mixed):
give each replica its share of the node's cores, not 1 and not all.

¹ The 10k p50 target was 30 ms when this was measured (FAIL then). It became 40 ms on
2026-12-21: the keyword half alone takes about 37 ms there (the common query word matches two
thirds of the rows, below the pruning threshold), no result-preserving SQL change made it
faster, and the client allows a search 300 ms before falling back to its cache.

## Load results (search pruning, 2026-12-19)

Same suite, compose stack and cpusets as Phase 7 below (**isolated cpusets on one host, 10-vCPU
Docker VM, not dedicated hardware**), `EMBED_THREADS=2`. "Before" is a run of the code without
the search changes on the same day. Targets unchanged.

| Measure (target)                                      | Before (same day, same cpusets)            | After                                     | Verdict |
| ----------------------------------------------------- | ------------------------------------------ | ----------------------------------------- | ------- |
| Search 1k — p50 ≤ 30 ms, p95 ≤ 80 ms                  | p50 29.9 / p95 39.1                        | p50 25.6 / p95 30.2                       | PASS    |
| Search 10k — p50 ≤ 30 ms, p95 ≤ 80 ms                 | p50 104 / p95 677                          | p50 73.7 / p95 170                        | FAIL    |
| Search 100k — p95 ≤ 150 ms                            | p95 13,978; **757 searches (23%) failed with HTTP 500** | p95 10,842; no failed request   | FAIL    |
| Write ack, search+write burst — p95 ≤ 50 ms           | split 323, combined 1,205                  | split 26.0, combined 35.6                 | PASS    |
| Embedding lag, search+write burst — p95 ≤ 2 s         | split 28.6 s, combined 7.9 s               | split 28.2 s, combined 84 ms              | FAIL (split) |
| Session context — p95 ≤ 200 ms / 304 ≤ 20 ms          | 85.4 / 5.1                                 | 54.5 / 3.6                                | PASS    |

- **Search on 100k rows does far more work per second.** Postgres completed 399 searches of the
  100k project in the search phase (73 before), at a mean database time of 2.8 s (6.7 s before);
  the pruned list was kept for 385 of them, the rest fell back to the full ranking. Measured one
  query at a time, the database time for 100k fell from ~359 to ~106 ms p50. Under 20 searches/s
  on three Postgres cores the 100k project still queues, so its p95 stays far above target. The
  "before" p50 for 100k (133 ms) looks better only because a quarter of those searches failed
  fast.
- **10k misses by about 2×.** Pruning starts at `PRUNE_MIN_ROWS` (30k): below that the rare terms
  do not fill the candidate pool and the extra count costs more than it saves. The remaining
  time is full-text matching and scoring.
- **Split-topology embedding lag is unchanged** (p95 28 s) while the combined server keeps up; this
  is the embed replica's throughput during the write burst, not search.

## Load results (Phase 7)

Measured on 2026-12-18 with `deploy/compose/load/run.sh` (the unchanged `tests/load` suite)
against the compose stack: **isolated cpusets on one host (10-vCPU Docker VM), not dedicated
hardware**. Postgres `0-2`, two api replicas `3-4`, embed `5-6` (`EMBED_THREADS=0`,
`EMBED_POLL_MS=100`), Caddy `7`, k6 `8-9`; the combined `--role all` server ran alone on `3-6`.
Projects of 1k / 10k / 100k rows; 20 searches/s (half cold) for 30 s per phase; the mixed phases
add 20 writes/s for 60 s on the 10k project. k6 latencies include Caddy and the Docker network;
server-side histograms are listed where they explain a result. Targets are the master plan's,
**unchanged**.

| SLO (target)                                          | Measured                                                                       | Verdict      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ | ------------ |
| Query embedding (warm, cache miss) — p95 ≤ 15 ms       | server p95 9.7 ms (search and mixed phases)                                    | PASS         |
| Search, project ≤ 10k rows — p50 ≤ 30 ms, p95 ≤ 80 ms   | 1k: p50 31.0 / p95 35.5 ms; 10k: p50 128.5 / p95 1,090 ms                      | FAIL         |
| Search, 100k-row project — p95 ≤ 150 ms                 | p95 15,899 ms (server db stage p95 2.7 s, p99 13.3 s)                           | FAIL         |
| Session context — p95 ≤ 200 ms                         | p95 73.3 ms                                                                    | PASS         |
| Session context, 304 (unchanged) — p95 ≤ 20 ms         | p95 9.1 ms                                                                     | PASS         |
| Write ack — p95 ≤ 50 ms                                | during the search+write burst: split 1,387 ms, combined 55 ms                  | FAIL         |
| Embedding lag — p95 ≤ 2 s                               | split 45.2 s with `EMBED_THREADS=0`; 0.86 s with `EMBED_THREADS=2` (diagnostic) | FAIL         |
| Recall canary (vs exact scan) — recall@10 ≥ 0.95        | not part of the load suite (the compose smoke's canary run passed, small corpus) | not measured |
| Sidecar-observed search, same region — p95 ≤ 250 ms    | no sidecar in this suite                                                       | not measured |

What the numbers say:

- **Search is Postgres-bound.** Query embedding stays under 10 ms; the time is in the search
  database stage (full-text matching and scoring of common query terms) on three pinned cores.
  Two diagnostic runs without the 100k project still showed a 340–830 ms p50 database stage while
  writes were running, in both topologies. This is the known search-SLO miss: common-term
  **search pruning** stays the deferred follow-up (it needs `src/knowledge/server/search/**`), and
  this phase did not change the targets or the search code.
- **`EMBED_THREADS=0` oversubscribes a container with fewer CPUs than its host.** Inside a cpuset
  (or under a CPU limit) the runtime still sees every CPU of the machine, so "all cores" started
  far more inference threads than the two it could use: embedding lag p95 28.4 s with `0` against
  0.86 s with `2` in otherwise identical diagnostic runs. Keep `0` only where the embed replica
  owns its node or has no CPU limit; otherwise set `EMBED_THREADS` to the CPU count it gets.
- **Split vs combined is inconclusive on one host.** The main run favoured `--role all` during the
  write burst (search p95 284 vs 2,263 ms), the diagnostic runs did not (1,079–1,217 vs
  2,089–2,544 ms), with Postgres saturated each time. Phase 4's notes in
  [`HA.md`](../src/knowledge/server/HA.md) reach the same conclusion. The split stays the
  default for its isolation and independent scaling on separate nodes.
- **A measurement on dedicated hardware (separate nodes for Postgres, api, embed and the load
  generator)** was open after this phase. It was done on 2026-12-19: "Load results (one machine
  per tier)" above.

Reproduce: `OUT=$TMPDIR/phase7-load deploy/compose/load/run.sh` (`LOAD_EMBED_THREADS`,
`SIZES`, `LOAD_CPUS_*` for the variants above; details in
[`deploy/compose/load/README.md`](../deploy/compose/load/README.md)).

## Troubleshooting

| Symptom                                           | Cause / fix                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| pods stuck in `wait-for-migrations`               | the migrate Job failed (`kubectl logs job/<release>-sentinal-knowledge-migrate`) or the app role cannot connect |
| `/readyz` 503 on an embed replica                 | model not loaded yet (startup probe allows 2 min) or the database is unreachable           |
| writes accepted but never searchable by vector    | no embed replica running, or embedding lag — check `sentinal_embedding_lag_seconds`         |
| embedding lag p95 above 2 s                       | embed replica oversubscribed or too few: set `EMBED_THREADS` to its CPUs (not `0` under a CPU limit), add embed replicas |
| 409 `PROJECT_UNASSIGNED`                          | the writer can write to several namespaces and no rule matches: assign the project          |
| 404 `PROJECT_NOT_FOUND` for a known project       | it is assigned to a namespace the caller cannot read (no existence leak)                    |
| 401 for every OIDC token                          | wrong `OIDC_AUDIENCE`/`OIDC_ISSUER`, or no `knowledge_tenant` claim (the Action is missing) |
| `helm template` fails on `terminationGracePeriodSeconds` | raise it above `drainMs/1000 + 15`                                                   |
| `too many connections`                            | `(replicas + Jobs) × DB_MAX` exceeds `max_connections`: lower `dbMax` or add PgBouncer      |
| canary Job failed                                 | ANN recall below 0.95: raise `EF_SEARCH` or `REINDEX` the HNSW index                         |
