# Knowledge server — compose stack

On-prem deployment of the Sentinal knowledge server with Docker Compose. The full
operator guide (HA, backups, upgrades, sizing, namespaces, Zitadel) is
[`docs/knowledge-server-operations.md`](../../docs/knowledge-server-operations.md).

| Service       | What it does                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------- |
| `postgres`    | `pgvector/pgvector:pg17`; `postgres/init.sh` creates `sentinal_owner`, `sentinal_app`, the DB |
| `tokens-init` | one-shot: creates an empty tokens file in the `secrets` volume if there is none               |
| `migrate`     | one-shot: `knowledge-server migrate` as the owner role (advisory-locked)                      |
| `api`         | **2 replicas**, `serve --role api` (every HTTP route, no embedding)                           |
| `embed`       | `serve --role embed`, `EMBED_THREADS=2`, `EMBED_POLL_MS=100` (the embedding queue)            |
| `lb`          | Caddy: round-robin over the api replicas; `/metrics` is not routed                            |
| `namespaces`  | one-shot: applies `examples/namespaces.txt` (idempotent)                                      |
| `canary`      | profile `canary`: the recall canary, exits 1 below recall@10 0.95                             |
| `tokens`      | profile `tools`: `knowledge-server tokens create/list/revoke`                                 |
| `admin`       | profile `tools`: `knowledge-server namespaces/projects/aliases …`                             |

Every image service runs as uid 10001 with a read-only root filesystem.

## Quick start (static tokens)

```bash
cd deploy/compose
cp .env.example .env && chmod 600 .env   # replace every change-me-* value
docker compose up -d --build --wait
docker compose run --rm tokens create --id agents --subject agents \
  --scope knowledge:read --scope knowledge:write --namespace endpoint
# → prints skt_… once; the servers pick the new token up within a second
curl -fsS http://127.0.0.1:8080/readyz
```

Agents then use `SENTINAL_KNOWLEDGE_URL=http://<host>:8080` and
`SENTINAL_KNOWLEDGE_TOKEN=skt_…`.

## TLS

`compose.tls.yaml` makes Caddy serve `https://$KNOWLEDGE_DOMAIN` with an automatic
certificate (the name must resolve to the host; ports 80 and 443 open):

```bash
docker compose -f compose.yaml -f compose.tls.yaml up -d --wait
```

## OIDC (Zitadel)

```bash
docker compose -f compose.yaml -f compose.oidc.yaml up -d --wait
```

Set `KNOWLEDGE_OIDC_ISSUER`, `KNOWLEDGE_OIDC_AUDIENCE` (the Zitadel project id) and the
introspection client in `.env`. The `knowledge_tenant` claim comes from a Zitadel Action;
`OIDC_SUBJECT_GRANTS_FILE` is the fallback for tokens without role claims
(`examples/subject-grants.example.json`). Replace `default` in `examples/namespaces.txt`
with your org id. Details: the operations guide.

## Namespaces

`examples/namespaces.txt` creates `endpoint` (auto-assigning unassigned projects whose
origin matches `github.com/endpoint-esports-ltd/*`) and `hcd`. Point
`KNOWLEDGE_NAMESPACES_FILE` at your own file and re-run `docker compose up namespaces`.

## Recall canary

```bash
# crontab: every 6 hours
17 */6 * * * cd /srv/sentinal/deploy/compose && docker compose --profile canary run --rm canary || logger -t sentinal-canary "recall canary failed"
```

`KNOWLEDGE_CANARY_TARGETS` is a comma list of `<tenant>/<projectId>`.

## Load testing

`load/` runs the repository's k6 suite (`tests/load`) against this stack with
Postgres, the replicas, Caddy and k6 on separate CPUs — see `load/README.md`.

## Tear down

```bash
docker compose down          # keeps the pgdata/secrets volumes
docker compose down -v       # also deletes the database and tokens
```
