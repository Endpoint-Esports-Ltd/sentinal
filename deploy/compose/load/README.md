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

## One machine per tier — `run-multihost.sh`

The same suite, phases and report with each tier on its own machine, driven over SSH with plain
`docker run` (no compose project spans hosts). Traffic crosses the real network: k6 → Caddy on
the API host → the api replicas → Postgres on another host.

```bash
LOAD_SSH_PG=db-host LOAD_ADDR_PG=10.0.0.10 \
LOAD_SSH_API=api-host LOAD_ADDR_API=10.0.0.11 \
LOAD_SSH_EMBED=embed-host LOAD_SSH_K6=db-host \
LOAD_CPUS_PG=0-13,16-29 LOAD_CPUS_K6=14-15,30-31 \
OUT=$TMPDIR/multihost-load deploy/compose/load/run-multihost.sh
```

| Role    | Runs                                                                      |
| ------- | ------------------------------------------------------------------------- |
| `PG`    | Postgres (`LOAD_ADDR_PG:55440`), the seeder (`oven/bun`), the image build |
| `API`   | 2 × `--role api` + Caddy (`LOAD_ADDR_API:18080`), then `--role all` alone |
| `EMBED` | `--role embed`                                                            |
| `K6`    | `grafana/k6`                                                              |

- `LOAD_SSH_*` are SSH destinations (aliases are fine); `LOAD_ADDR_*` the addresses the other
  hosts reach PG and API on. Hosts may repeat; keep shared ones apart with `LOAD_CPUS_PG` /
  `LOAD_CPUS_K6`.
- The image is built on the PG host from `git archive ${LOAD_REF:-HEAD}` and copied to the API
  and EMBED hosts with `docker save | docker load` through the machine running the script.
- Docker runs as `LOAD_DOCKER` (default `sudo docker`). ONNX threads are set per container:
  `LOAD_EMBED_THREADS` (embed node, default `0` = every core, it owns its machine),
  `LOAD_EMBED_THREADS_API` (each of the two api replicas, default half the API host's cores,
  at least 1 — with `0` both runtimes used every core and oversubscribed the node) and
  `LOAD_EMBED_THREADS_ALL` (`--role all`, alone on the API host, default `0`). The report
  prints all three. `LOAD_PG_ARGS` passes extra `postgres -c` settings.
- Everything is named `mhload-*`. On exit, whatever happens, every `mhload-*` container and its
  volumes, the `mhload` network, the remote work dir `~/sentinal-mhload` and each image the run
  pulled or built are removed. Images that were already present stay; so does the PG host's
  Docker build cache.
- Passwords are random per run and travel in `0600` env files, never on a command line; k6 runs
  as the remote user so `seed.json` (credentials) stays `0600`.
