# Knowledge-server load suite (k6)

Phase 4 Task 15: measures the master plan's server-side SLO table against a
real server and Postgres, with k6 running in the `grafana/k6` Docker image.

```bash
ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:5432/postgres tests/load/run.sh
```

`ADMIN_URL` must be a superuser (it creates the `sentinal_load` database, the
`sentinal_load_app` role and runs the migrations). Output goes to
`$OUT` (default `$TMPDIR/sentinal-load`): `seed.json` and `tokens.json`
(0600, hold the load token), `out/*.json` (k6 summaries),
`out/*.metrics` (server `/metrics` before/after each run), server logs, and
`report.md`.

| File               | Role                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------- |
| `seed.ts`          | DB + role + migrations; 1k/10k/100k-row projects (synthetic, clustered vectors); token |
| `lib.js`           | k6 helpers: search (warm / cold), session context (200 / 304), write                   |
| `thresholds.js`    | the SLO table as k6 thresholds (never abort; verdicts land in the summary)             |
| `search.js`        | search per size × warm/cold, constant arrival rate                                     |
| `session-start.js` | `/session-context` first fetch (200) and revalidation (304)                            |
| `mixed.js`         | **the gate:** searches while a write burst keeps the embed queue busy                  |
| `run.sh`           | seed → split `--role api` :7531 + `--role embed` :7532 → `--role all` :7533 → report   |
| `report.ts`        | k6 summaries + `/metrics` histogram deltas → markdown tables                           |

`run.sh` deletes what `mixed.js` wrote to the 10k project before the `--role all`
phase and at the end (rows above the seeded max id; vectors, entities and embed jobs
cascade), so every phase and every later run starts from the seeded rows with no
embed backlog.

Knobs (env): `SIZES` (default `1000,10000,100000`), `RATE` (searches/s,
default 20), `WRITE_RATE` (default 20), `EMBED_ROLE_THREADS` / `EMBED_ROLE_POLL_MS`
(the `--role embed` replica, default 0 = all cores / 100 ms), `DURATION` (per search scenario,
default 30s), `MIXED_DURATION` (default 60s), `EMBED_THREADS`,
`SKIP_SEED=1` (reuse the seeded database), `K6_IMAGE`.

Notes:

- **Seeded vectors are synthetic** (stored under the server model's key, so
  no embedding job runs for them): the vector half measures latency, not
  relevance. Queries are real text and are embedded by the server.
- **Cold** searches append a never-seen token, so they miss both the result
  cache and the query-embedding cache; **warm** searches repeat seeded queries.
- The servers run with `RATE_PER_MIN=0`: one load token would otherwise hit
  the per-principal limit (600/min by default).
- Query embedding and embedding lag are server histograms
  (`sentinal_search_stage_seconds{stage="embed"}`,
  `sentinal_embedding_lag_seconds`), reported as the quantile of the delta
  between the before/after scrapes (bucket interpolation, so coarse).
- Docker Desktop reaches the host's loopback through `host.docker.internal`.
- Servers are stopped by PID and the k6 container by name
  (`sentinal-load-k6`) when the script exits.
- The k6 scripts run only inside k6; they are verified by running this suite.
  `seed.ts` and `report.ts` have unit tests (`bun test tests/load/`).
