# Knowledge server — client guide

> **Preview.** The knowledge server is optional and new. Without a configured server Sentinal is
> unchanged. Search is slower than its targets on large projects; see [Limits](#limits) before
> relying on it for big or busy teams.

Sentinal's memory, spec history and notifications normally live in one local SQLite database
(`~/.sentinal/memory.db`). A **knowledge server** shares them: every checkout of a repository, on
any machine, at any path, reads and writes the same project memory. That is what lets an
**ephemeral agent** (a CI job or a hosted agent whose home directory is thrown away after each run)
remember what earlier jobs learned, and lets a **team** share decisions while keeping each
person's raw error captures private.

This guide is for people and agents that **use** a server. Running one (images, Postgres, Helm,
tokens, OIDC) is in the [operations guide](knowledge-server-operations.md).

- [How it works](#how-it-works)
- [Quick start (one env var)](#quick-start-one-env-var)
- [`knowledge.json`](#knowledgejson)
- [Routing and discovery](#routing-and-discovery)
- [Team use](#team-use)
- [Agent jobs](#agent-jobs)
- [Humans: `knowledge login`](#humans-knowledge-login)
- [CLI reference](#cli-reference)
- [Two common setups](#two-common-setups)
- [Running the end-to-end tests](#running-the-end-to-end-tests)
- [Limits](#limits)

## How it works

- **The client lives in the sidecar.** Claude Code hooks, the MCP tools and both OpenCode plugins
  already talk to the local sidecar; the sidecar decides, per project, whether a call stays local
  or goes to a server. No hook or plugin needs configuring.
- **Project id.** A server knows a project by a **portable id** derived from the repository, not
  from its path: `pid1_<sha256>` of the normalized `origin` remote (else the only remote), or
  `pid1r_…` of the root commit when there is no remote. A checkout with neither gets a local-only
  `pidl_` id and its memory never leaves the machine. Worktrees and subdirectories use their main
  checkout's id. `SENTINAL_PROJECT_ID` overrides it for the project the process was launched in; a
  committed `.sentinal/project-id` is honoured only when it equals the remote-derived id or you
  opt in (`trustProjectIdFiles: true`, or `SENTINAL_TRUST_PROJECT_ID_FILE=1`).
- **Writes** go to the server at once (write-through) and are also queued in a local **outbox**,
  so a write made while the server is down is never lost: the sidecar retries in the background,
  at session end (up to 3 s) and at shutdown (up to 5 s), and `sentinal knowledge flush` sends it
  on demand. Every write carries a client uid, which the server uses as its idempotency key: a
  retried write never creates a second row.
- **Reads** (session-start restore, `memory_search`, `memory_get`, timelines) are answered by the
  server. Ids of server rows are shown as large numbers (≥ 2⁴⁰); they are handles, valid with any
  memory tool and with `knowledge promote`.
- **Without a server**, or with `SENTINAL_KNOWLEDGE_MODE=local`, nothing changes: memory is local.

## Quick start (one env var)

The smallest setup is one server given by environment variables (the implicit server `env`):

```bash
export SENTINAL_KNOWLEDGE_URL=https://knowledge.example.com
export SENTINAL_KNOWLEDGE_TOKEN=skt_…           # or SENTINAL_KNOWLEDGE_TOKEN_FILE=/path/to/token
export SENTINAL_KNOWLEDGE_NAMESPACE=acme        # optional: namespace for new projects
sentinal knowledge status                         # reachable, auth ok, outbox
```

`http://` is accepted only on loopback; anything else must be `https://`. Restart the sidecar
(`sentinal sidecar stop`; it restarts on next use) after changing these variables, because the
sidecar reads them when it starts.

| Variable                         | Meaning                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `SENTINAL_KNOWLEDGE_URL`         | the implicit server's URL (added after the servers in `knowledge.json`)               |
| `SENTINAL_KNOWLEDGE_TOKEN`       | its bearer token (a static `skt_…` token or an OIDC personal access token)            |
| `SENTINAL_KNOWLEDGE_TOKEN_FILE`  | read the token from a file instead (re-read on every request)                         |
| `SENTINAL_KNOWLEDGE_NAMESPACE`   | its default namespace for projects not yet assigned                                   |
| `SENTINAL_KNOWLEDGE_CONFIG`      | path of `knowledge.json` (default `$SENTINAL_HOME/knowledge.json`)                    |
| `SENTINAL_KNOWLEDGE_MODE`        | `auto` (default), `local` (ignore every server), `remote` (a missing config is an error) |
| `SENTINAL_KNOWLEDGE_OUTBOX_DIR`  | keep the outbox in `<dir>/outbox.db` instead of the memory DB (see [Agent jobs](#agent-jobs)) |
| `SENTINAL_PROJECT_ID`            | portable id for the launch project (e.g. a checkout without a remote)                 |

## `knowledge.json`

Several servers, credentials and team defaults go in `$SENTINAL_HOME/knowledge.json`
(`~/.sentinal/knowledge.json` by default). Unknown keys are ignored, so an older sidecar never
breaks on a newer file.

```json
{
  "servers": [
    {
      "name": "acme",
      "url": "https://knowledge.acme.example.com",
      "tokenEnv": "ACME_KNOWLEDGE_TOKEN",
      "match": { "origins": ["github.com/acme/*"] },
      "defaultNamespace": "acme"
    },
    {
      "name": "globex",
      "url": "https://knowledge.globex.example.com",
      "login": true,
      "oidc": { "issuer": "https://auth.globex.example.com", "clientId": "<client-id>" },
      "match": { "origins": ["github.com/globex/*"] }
    }
  ],
  "visibility": { "autoCapture": "private", "default": "team" }
}
```

| Server key         | Meaning                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------- |
| `name`             | the route name used by the CLI (`--route`, `--server`) and in project files             |
| `url`              | `https://…` (`http://` only on loopback), no credentials in the URL                     |
| `token`            | inline token — prefer one of the next three                                             |
| `tokenEnv`         | name of an environment variable holding the token                                       |
| `tokenFile`        | path of a file holding the token (re-read on every request)                             |
| `login: true`      | the token comes from `sentinal knowledge login` (needs `oidc: { issuer, clientId }`; optional `oidc.endpointHosts`, `oidc.clientSecretEnv` / `oidc.clientSecretFile`, `oidc.bearer`) |
| `match`            | `{ projectIds?: [...], origins?: ["github.com/acme/*"] }` — projects this server covers |
| `defaultNamespace` | namespace for a new project the server cannot place by its own rules                    |
| `visibility`       | per-server override of the visibility defaults below                                    |
| `discover`         | ask this server about projects its `match` does not cover (default `true`)              |

At most one of `token`, `tokenEnv`, `tokenFile`, `login` per server.

**Visibility defaults.** `autoCapture` applies to auto-captured `error` and `fix` observations
(built-in default `private`); `default` to everything else (built-in default `team`); `byType`
overrides per observation type. `memory_save` takes an explicit `visibility` too.

**Project-local file.** A repository may commit `.sentinal/knowledge.json` containing **only**
`{ "server": "<name>" }`, to pick one of _your_ servers; it is honoured only when that server's
`match` covers the repository. Any `url`, `token`, `tokenEnv`, `tokenFile` or `login` key in it is
a hard error and the project stays local, so a cloned repository can neither redirect your memory
nor borrow a credential. `sentinal knowledge servers` (and `doctor`) name the offending key, and
`knowledge servers` exits 1.

## Routing and discovery

For each project the client picks one `(server, namespace)`, in this order:

1. a cached association from an earlier run (`$SENTINAL_HOME`);
2. **discovery**: `POST /v1/locate` on the servers whose `match` covers the project, then on the
   others (unless `discover: false`). Exactly one server that already knows the project wins;
3. the only server whose `match` covers the project, or the only configured server — the server
   then assigns the project itself (its namespace rules, else your `defaultNamespace`);
4. otherwise the project is **unresolved**: hooks and agents keep its memory **local** and raise
   one notification ("Knowledge server: project not resolved"), shown in the next session-start
   digest; `sentinal knowledge assign` lets you choose, and `knowledge push` uploads what was kept
   local meanwhile.

Discovery comes before `match`: a project that one server already holds stays there even if
another server's `match` also covers it.

On the server side a new project is assigned by the namespace rules (origin globs or explicit
ids). A project two namespaces' rules both claim, or one the writer could put in several
namespaces with no rule, is answered `409 PROJECT_UNASSIGNED` with the namespaces the caller can
write; the client keeps the write local until someone assigns the project. A project in a
namespace the caller cannot read is a `404 PROJECT_NOT_FOUND`, byte-identical to an id that does
not exist — a server never reveals what it holds to someone who may not see it.

## Team use

- **Authors.** The server records who wrote each row: `token:<subject>` for a static token, the
  OIDC subject for a login. `memory_search` shows an `Author` column for server rows and takes an
  `author` filter (local rows have no author).
- **Private and team.** Auto-captured errors and fixes are **private** by default: only their
  author sees them. Decisions, discoveries and patterns saved on purpose are **team**: everyone
  with read access to the namespace sees them.
- **Promote.** `sentinal knowledge promote <id>` (author only) turns your private row into a team
  row; `--shared` also marks it curated. Take the id from your own `memory_search` output.
- **Usage.** Search hits you use are reported to the server in the background
  (`POST /v1/projects/{id}/usage`), which counts them toward a namespace's auto-promotion threshold
  (your own private rows only). Reading a row (`memory_get`, timelines) never counts as a use.
- **Paths.** Absolute paths inside your checkout are rewritten repository-relative before they
  leave your machine, so a teammate's checkout at another path recalls the same rows.
- **Dedupe.** Identical team observations from different people merge into one row (the server
  keeps every author); a private row only merges with the same author's private row.

## Agent jobs

An ephemeral job needs two environment variables and, if you want writes made during an outage to
survive the job, a persistent outbox directory:

```bash
# job environment (example)
export SENTINAL_KNOWLEDGE_URL=https://knowledge.example.com
export SENTINAL_KNOWLEDGE_TOKEN="$KNOWLEDGE_TOKEN"            # a per-namespace write token or PAT
export SENTINAL_KNOWLEDGE_OUTBOX_DIR=/persistent/sentinal-outbox   # optional, a volume that outlives the job

# … the agent runs; Claude Code / OpenCode use Sentinal as usual …

# teardown: deliver anything still queued, fail the job if it could not
sentinal knowledge flush --timeout 60s
```

- **Start**: the job's first session restores the project's team memory from the server; nothing
  has to be on the job's disk.
- **During the job**: every write is sent at once; if the server is unreachable it waits in the
  outbox and is retried in the background.
- **Teardown**: `knowledge flush` exits **0** when nothing is left (`sent N, unsent 0 (dead
  letters 0)`) and **1** while anything remains, so a job can fail or retry. `knowledge status`
  exits 1 and reports on stderr when a server is unreachable.
- **A killed job** (SIGKILL, no session end, no shutdown flush): writes that reached the server
  before the kill are kept. Writes still queued are lost with the job's home — unless the outbox
  is on `SENTINAL_KNOWLEDGE_OUTBOX_DIR`, in which case the next job (same URL and same token
  identity) delivers them with `knowledge flush`.
- **Security: queued writes are bound to where they were queued.** If the route's URL, the token's
  subject or the login identity (subject or tenant) changed since a write was queued, the flush
  does not send it under the new identity: it becomes a **dead letter**.
  `sentinal knowledge dead-letters` lists dead letters by id, kind, route and project — never
  their content; `--requeue <id|all>` re-binds them to the current route (patches and deletes also
  need `--yes`) and `--drop <id|all>` deletes them. A token refresh of the same identity keeps
  draining normally.
- **Hooks without a sidecar.** A hook that cannot reach the sidecar falls back to the local
  database and does not route; start the sidecar (any MCP call, or `sentinal sidecar start -d`)
  before driving hooks from a script.

## Humans: `knowledge login`

People sign in with the OAuth device flow instead of handling tokens. Add a server with
`login: true` and `oidc: { issuer, clientId }` to your `knowledge.json` (your administrator gives
you both values), then:

```bash
sentinal knowledge login                 # the only login server; --route <name> to pick one
# open the printed URL, enter the code, approve
sentinal knowledge status
sentinal knowledge logout                # removes (and, when the issuer supports it, revokes) the token
```

**Endpoints on another host.** Sentinal sends tokens only to the issuer's host. If your
provider's token, device-authorization or revocation endpoints live on another host, list it,
exactly, in `oidc.endpointHosts`:

```json
"oidc": {
  "issuer": "https://auth.example.com",
  "clientId": "<client-id>",
  "endpointHosts": ["tokens.example.net"]
}
```

- Every listed host receives your **refresh token**: list only hosts your provider documents.
- Entries are bare hosts, matched exactly on `host[:port]` (`tokens.example.net` does not allow
  `tokens.example.net:8443`). No scheme, path or wildcard; IDN hosts in punycode; IPv6 is not
  supported. A bad entry makes the server's `oidc` block invalid (login and refresh say so).
- Refresh re-checks the saved token endpoint against the current config before each request:
  removing a host, changing the issuer or breaking the block stops refreshes, and
  `knowledge login` is needed again.
- The `oidc` block is read only from your user config (`$SENTINAL_HOME/knowledge.json` or
  `SENTINAL_KNOWLEDGE_CONFIG`), never from a project file. Never point
  `SENTINAL_KNOWLEDGE_CONFIG` at a file inside a repository.

**Client secret.** Some providers (Google among them) require a client secret on the token
endpoint even for the device flow. Give it by reference, never inline:

- `oidc.clientSecretFile`: a file holding the secret (keep it at mode 0600, outside any
  repository). **Recommended**: the background sidecar refreshes tokens and may not see variables
  exported in your shell.
- `oidc.clientSecretEnv`: the name of an environment variable holding it.

The secret goes to the token endpoint (login and refresh) and the revocation endpoint, never to
the device-authorization endpoint, and never into the token store, logs or messages. If it cannot
be read, login fails and refresh is refused, both naming the variable or file.

**id_token as the bearer.** If your provider's access tokens are opaque and cannot be introspected
(Google's), set `oidc.bearer: "id_token"`: Sentinal then sends and refreshes the id_token, which
the server verifies as a JWT whose audience is the client id. A refresh that returns no id_token,
or one naming another person, fails with a warning and leaves the stored login to expire; run
`knowledge login` again. Changing `bearer` after logging in stops refreshes until you log in again.

**Google.** With a Google "TVs and Limited Input devices" client (ask your administrator for the
client id and secret; the server side is in the
[operations guide](knowledge-server-operations.md#google-oidc)):

```json
"oidc": {
  "issuer": "https://accounts.google.com",
  "clientId": "<client-id>.apps.googleusercontent.com",
  "clientSecretFile": "/path/to/google-client-secret",
  "endpointHosts": ["oauth2.googleapis.com"],
  "scope": "openid email",
  "tenantClaim": "hd",
  "bearer": "id_token"
}
```

Google rejects the default `offline_access` scope for this flow, hence `scope`. This setup was
tested against a simulated provider, not against Google itself.

Tokens are stored in `$SENTINAL_HOME/knowledge-tokens/<server>.json` (mode 0600) and refreshed
automatically when less than 5 minutes remain. Logging in again as **another** person or
organisation does not send what the previous identity queued: those writes become dead letters
(above). The identity provider side is described in the operations guide's
[Zitadel section](knowledge-server-operations.md#zitadel-oidc).

## CLI reference

| Command                                                               | What it does                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `sentinal knowledge servers`                                          | configured servers and how the current project resolves (server/namespace, via, id) |
| `sentinal knowledge status`                                           | per server: reachable, auth, the project, outbox and dead letters (exit 1 when unreachable) |
| `sentinal knowledge assign [--server <s>] [--namespace <ns>]`         | assign the current project (asks when not given, offering the namespaces you can write) |
| `sentinal knowledge namespaces [--access read\|write\|admin] [--server <s>] [--project <id>] [--json]` | namespaces you hold that access on, per server (default `write`, for the current project); exit 1 when a server cannot answer |
| `sentinal knowledge flush [--timeout 30s]`                            | send queued writes and specs now; exit 1 while any remain                            |
| `sentinal knowledge push [--map k=id] [--server] [--namespace] [--non-interactive] [--dry-run]` | import local, never-sent observations and specs (idempotent); exit 1 while anything is unsent, unmappable or unresolved |
| `sentinal knowledge promote <id> [--shared]`                          | make your private server row team-visible                                            |
| `sentinal knowledge dead-letters [--requeue <id\|all>] [--drop <id\|all>] [--yes]` | list, requeue or drop dead letters                                     |
| `sentinal knowledge login [--route <name>]` / `logout [--route <name>]` | device-flow sign-in / sign-out                                                     |
| `sentinal doctor`                                                     | includes the knowledge configuration and reachability                                |

## Two common setups

**One server per organisation.** Each organisation runs its own server; a person working for two
lists both, and `match` routes each repository:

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
      "oidc": { "issuer": "https://auth.globex.example.com", "clientId": "<client-id>" },
      "match": { "origins": ["github.com/globex/*"] }
    }
  ]
}
```

**One server, one namespace per organisation.** A single entry; the server's namespace rules (or
discovery) place each project, and tokens or IdP roles decide who sees which namespace:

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

## Running the end-to-end tests

`bun run e2e:knowledge` builds the CLI and runs the opt-in knowledge E2E
(`tests/e2e/knowledge*.e2e.ts`). It needs Docker with the `pgvector/pgvector:pg17` image present
(`SENTINAL_E2E_KNOWLEDGE_PULL=1` allows a pull) and the embedding model `Xenova/gte-small`, which a
first run downloads into `$TMPDIR/sentinal-e2e-knowledge-models` (override with
`SENTINAL_E2E_KNOWLEDGE_MODEL_CACHE`); without them every file **skips with the reason**. A bare
`bun test` never runs it.

Everything is isolated: a Postgres in a `phase8-`-prefixed container (removed afterwards), the
server run from source in its own temporary home, and each agent job in a sandbox with a fresh
`HOME`/`SENTINAL_HOME`; the inherited `SENTINAL_KNOWLEDGE*`, `DATABASE_URL`, `PG*` and
`OPENCODE*` variables are scrubbed, and every test asserts nothing was written to your real
`~/.claude`, `~/.config/opencode`, `~/.opencode` or `~/.sentinal`.

| File                          | Proves                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `knowledge-ephemeral.e2e.ts`  | job B (fresh home, other path) recalls job A's memory at session start and via `memory_search` |
| `knowledge-team.e2e.ts`       | private auto-capture, team decisions with author, `promote`, path normalization, team dedupe |
| `knowledge-outage.e2e.ts`     | outage + `flush`, `WRITE_TIMEOUT` replays the same uid, killed job with and without an outbox dir |
| `knowledge-security.e2e.ts`   | dead letters after a URL, token-subject or login-identity change; refresh still drains      |
| `knowledge-routing.e2e.ts`    | namespaces by origin, hidden projects (404), project move, two servers, discovery, 409, project-local file |
| `knowledge-opencode.e2e.ts`   | OpenCode 2 (real `@opencode/cli`) and OpenCode 1 (**bundle smoke only**) restore and capture |

The OpenCode 1 case loads the built `targets/opencode/dist/sentinal.mjs` with a mock plugin
context in a sandboxed `bun` process; it is **not** a real OpenCode 1 binary (OpenCode 1 and 2
cannot be installed side by side).

## Limits

Known gaps, stated plainly; each is a recorded follow-up of the
[master plan](plans/2026-12-18-distributed-knowledge-server.md#deferred-follow-ups).

- **Search latency on mid-sized projects.** With one machine per tier (2026-12-19), every load
  target passes except search p50 on a 10k-row project (54 ms against 30 ms; p95 66 ms meets its
  80 ms) and query-embedding p95 during heavy search on a shared 8-thread api node (19.9 ms
  against 15 ms). On one shared host, Postgres limits search far more (100k rows p95 ≈ 11 s at
  20 searches/s on three cores, against 142 ms on its own node).
- **Filtered vector search** may return fewer vector candidates than `limit` on projects above
  ~30k rows when type/author/validity/visibility filters are set.
- **Private session recall** sits at the acceptance boundary (server .884 vs local .916).
- **Google login is untested against Google.** It is built from Google's documentation and
  tested against a simulated provider. Unverified: whether Google's refresh returns a new id_token
  (if not, you log in again about hourly), which `iss` form its id_tokens carry (the operations
  guide configures both; should a refresh return the other form, it is refused as "a different
identity" and you log in again), and whether `hd` arrives with scope `openid email`.
- **OpenCode 1** is covered by a bundle smoke, not by a real OpenCode 1 binary.
- **Not synced**: TDD cycles, worktrees and session liveness stay local by design.
