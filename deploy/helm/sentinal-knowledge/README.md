# sentinal-knowledge Helm chart

Deploys the Sentinal knowledge server on Kubernetes in the recommended **split topology**:
`--role api` replicas (≥ 2, anti-affinity, PDB) behind a Service/Ingress, and dedicated
`--role embed` replicas (`EMBED_THREADS=2` = its CPU request, `EMBED_POLL_MS=100`, PDB) that drain the embedding
queue. Operator guide: [`docs/knowledge-server-operations.md`](../../../docs/knowledge-server-operations.md).

## Install (external HA Postgres)

```bash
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

Dev only: `--set postgresql.bundled.enabled=true` runs a single pgvector pod with generated
passwords (kept across upgrades). No HA, no backups.

## What it renders

| Object                         | Notes                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| Deployments `-api`, `-embed`   | probes: startup + liveness `/healthz`, readiness `/readyz`; read-only rootfs, uid 10001, no caps |
| init `wait-for-migrations`     | `migrate --status` with the app URL until the schema is current                                  |
| Job `-migrate`                 | `pre-install,pre-upgrade` hook (owner URL); a plain per-revision Job with the bundled dev DB     |
| Secret `-migrate`              | hook, deleted after the hooks succeed (or `migrate.existingSecret`)                              |
| Job `-namespaces` + ConfigMap  | `post-install,post-upgrade`; applies `namespaces:` with the app role (no admin token)            |
| CronJob `-canary`              | `canary.enabled`; exits 1 below recall@10 0.95                                                   |
| Services, Ingress              | Ingress routes only `/v1`                                                                        |
| PDBs, HPAs                     | HPAs off by default — they need metrics-server                                                   |
| ServiceMonitor, PrometheusRule | Prometheus Operator; a ServiceMonitor switches `METRICS` to `public` (in-cluster only)           |

## Key values

| Value                                  | Default    | Meaning                                                                                       |
| -------------------------------------- | ---------- | --------------------------------------------------------------------------------------------- |
| `api.replicaCount`                     | 2          | minimum 2 (schema)                                                                            |
| `embed.replicaCount`                   | 1          | any number is safe (`FOR UPDATE SKIP LOCKED`)                                                 |
| `server.drainMs`                       | 10000      | drain on stop                                                                                 |
| `server.terminationGracePeriodSeconds` | 40         | must be > `drainMs/1000 + 15` — rendering fails otherwise                                     |
| `server.writeTimeoutMs`                | 30000      | 503 `WRITE_TIMEOUT` after this                                                                |
| `server.metrics`                       | `loopback` | `loopback` / `public` / `off`                                                                 |
| `auth.modes`                           | `tokens`   | `tokens`, `oidc` or `oidc,tokens`                                                             |
| `database.existingSecret`              | —          | keys `database-url`, `tokens.json`, `oidc-introspection-client-secret`, `subject-grants.json` |
| `migrate.existingSecret`               | —          | key `migrate-database-url`                                                                    |

Tests: `bun test deploy/tests/helm.test.ts` (renders with local `helm` or `alpine/helm` in Docker).
