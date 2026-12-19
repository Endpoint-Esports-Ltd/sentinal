# Load overlay — `tests/load` against the compose stack

`run.sh` runs the repository's k6 suite ([`tests/load`](../../../tests/load/README.md), unchanged)
against the compose stack, with each tier on its own CPUs (`compose.load.yaml`):

| Service               | Default cpuset | Notes                                              |
| --------------------- | -------------- | -------------------------------------------------- |
| `postgres`            | `0-2`          | published on `127.0.0.1:55432` for the seeder only |
| `api` (2 replicas)    | `3-4`          | both replicas share the set                        |
| `embed`               | `5-6`          | `EMBED_THREADS=0`, `EMBED_POLL_MS=100`             |
| `lb` (Caddy)          | `7`            | k6 → Caddy → api for the split phases              |
| `k6` (`grafana/k6`)   | `8-9`          | on the compose network                             |
| `all` (profile `all`) | `3-6`          | `--role all`, run alone after lb/api/embed stop    |

Override a set with `LOAD_CPUS_POSTGRES`, `LOAD_CPUS_API`, `LOAD_CPUS_EMBED`, `LOAD_CPUS_LB`,
`LOAD_CPUS_K6`, `LOAD_CPUS_ALL`. `run.sh` refuses to start when Docker has fewer CPUs than the
highest set needs. These are **isolated cpusets on one host**, not dedicated hardware: the tiers
still share memory bandwidth, caches and the Docker VM's disk.

```bash
# Builds phase7-sentinal-knowledge:load, or reuse an image with IMAGE=<tag>.
OUT=$TMPDIR/phase7-load deploy/compose/load/run.sh
```

Phases (file names as in `tests/load/run.sh`, so `tests/load/report.ts` reads them): seed
`sentinal_load` (1k / 10k / 100k rows; `SKIP_SEED=1` reuses it) → `search`, `session`,
`mixed-split` against the split stack → `mixed-all` against `--role all` → `$OUT/report.md`.
Knobs: `SIZES`, `DURATION` (30s), `MIXED_DURATION` (60s), `RATE` (20/s), `WRITE_RATE` (20/s).

`/metrics` stays on loopback: the scrapes run inside each container, and the two api replicas'
scrapes are concatenated (the report sums their buckets). The server-side rows of the report are
the servers' own histograms; the k6 rows include Caddy and the network. The project is
`phase7-load`, removed with its volumes (`down -v`) on exit. Results: the "Load results" section
of [`docs/knowledge-server-operations.md`](../../../docs/knowledge-server-operations.md).
