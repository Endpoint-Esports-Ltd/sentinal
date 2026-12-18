# Retrieval Core + Eval Harness

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Build one pure-TypeScript retrieval core (`src/retrieval/`) that the local sidecar and the knowledge server both use, plus an offline evaluation harness that gates every retrieval choice. The model spike's result fixes the default embedding model.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts, "Retrieval & performance design").
**Dependencies:** None

## Scope (from master plan)

- **Model decision.** Take the 2026-12-18 spike result (below) as the default model, dtype and representation. Record it in this plan and in `src/retrieval/models.ts`, a registry of supported models with their id, dim, pooling, query/document prefixes, max tokens and dtype.
- **Loading in the compiled binary (do this first, as a spike).**
  - v3 pulls in `onnxruntime-node` and possibly `sharp`. Prove that the v3 embedder loads inside the `bun build --compile` binary and through the setup bundle (`sentinal memory setup`, `src/memory/native-deps.ts`, `setup*.ts`), on macOS arm64 and Linux x64.
  - **Add** `@huggingface/transformers` next to `@xenova/transformers` without removing it. The old package goes only after Phase 10 has re-embedded existing data and a release has shipped both.
  - Update `setup.test.ts`, which reads the package version, and the `target-assets.test.ts` bundle guard to cover the new package.
  - The embedder takes an **injected module loader**, so the sidecar (Phase 10) and the server (Phase 2) both use the loader this phase provides. Phase 9 owns `native-deps.ts`/`setup*.ts` in Wave 1 for this reason.
- **Embedder** on `@huggingface/transformers` v3, an external in the compiled binary (like `@xenova/transformers` today):
  - `embedQueries` / `embedDocuments` apply the model's prefixes. Set the dtype explicitly.
  - `intraOpNumThreads` is configurable.
  - It can run inside a Worker, and a warmup function is exposed for readiness checks.
  - A query-embedding LRU is keyed by `model|dtype|normalized text`.
  - Long documents are chunked to fit the model's context.
- **Pure functions** (the API in the master plan's "Retrieval core API" contract):
  - `composeEmbeddingText`, `identifierTokens` (camelCase/snake/path splitting), `extractEntities` (deterministic), and `rrf` (k=60).
  - `applyFreshness`, moved from `src/memory/search/freshness.ts` semantics with decay at search time only. Phase 10 switches local search to use it.
  - `mmr`, `packToBudget` (token estimation consistent with `SENTINAL_BYTES_PER_TOKEN`), `buildSessionContext` and `renderContextIndex`.
  - `normalizePaths(text, {repoRoot, home})` (D11). Absolute paths under the repo root (any checkout or worktree of it) become repo-relative, and the home prefix becomes `~`. It is pure and idempotent, with tests over macOS, Linux and Windows path forms and `/private/var` realpaths.
  - `checkCitation(citation, readFile)` (staleness by content hash) and a supersession rule helper (same type, same file and near-duplicate title).
- **Purity guard:** add a test that fails if `src/retrieval/**` imports `bun:sqlite`, `pg`, `Bun.SQL` or any `src/memory` store module.
- **Eval harness** (`tests/eval/`, opt-in, `bun run eval:retrieval`):
  - A frozen, **sanitized** fixture corpus and query sets by category: paraphrase, identifier/path, error→fix, and session-start contexts. These are built from the spike's method; no private content is committed without the user's review, so the harness also supports a synthetic corpus.
  - An adapter interface, so the same harness scores the local SQLite pipeline (Phase 10) and the server pipeline (Phase 2).
  - Metrics: Recall@5/10, MRR@10, nDCG@10 per category, injected tokens for session context, and paired-bootstrap CIs against a stored baseline. Results go to JSON, and a regression threshold fails the run.
- **Files (owned):** `src/retrieval/**`, `tests/eval/**`, `package.json`/`bun.lock` (adds `@huggingface/transformers`), build externals in `package.json` scripts, `scripts/release-build.mjs`, `scripts/pre-release.mjs`, `src/memory/native-deps.ts`, `src/memory/setup*.ts` (+ tests), and `src/cli/target-assets.test.ts`. Check the transformers.js v3 API with Context7 first.

## Spike result (2026-12-18)

Source: the `embed-spike` folder in OpenCode's temp directory (`REPORT.md`, `results.json`, `evalset.json`, `scripts/`).
Setup: 1,876 real observations, searched globally, top-10. 216 queries: A paraphrase (106), B identifier/path (40), C error→fix (40), plus D (30), a no-shared-words robustness set. Hardware: M1 Max, transformers.js 3.8.1.

| System (nDCG@10)                                          | all  | A    | B    | C    | D    |
| --------------------------------------------------------- | ---- | ---- | ---- | ---- | ---- |
| Today: MiniLM per-field, 0.7/0.3 fusion                   | .738 | .799 | .429 | .884 | .558 |
| Today's FTS query alone (AND of quoted terms)             | .260 | .044 | .217 | .876 | .000 |
| BM25 OR + identifier-split column                         | .882 | .881 | .837 | .929 | .436 |
| **gte-small q8, composed vector + RRF(identifier FTS)**   | .875 | .962 | .641 | .877 | .590 |
| EmbeddingGemma q8 768, same                               | .880 | .943 | .658 | .932 | .653 |
| EmbeddingGemma q8, vector only                            | .819 | .940 | .424 | .891 | .806 |

**Decisions taken from the spike:**

- **Default model: `Xenova/gte-small`, q8, 384 dims, mean pooling, no prefixes.** It ties EmbeddingGemma in hybrid search (+.005, not significant) at about 1/10 of the cost:
  - 32 MB on disk, about 140 MB of RAM;
  - query p50 2.3 ms / p95 3.8 ms;
  - 38 docs/s at batch 32.

  q8 is within 0.02 of fp32 for every small model.
- **Representation:** one composed vector per observation (5.5× fewer rows than per-field). About 20% of composed documents exceed 512 tokens (p95 about 940): chunk them, max-pool scores per observation, and cap at 4 chunks.
- **Fusion:** RRF(k=60) of the vector list and an **OR-query** FTS with the identifier-split column (+.016 over plain BM25 inside RRF, significant). Drop the AND-of-quoted-terms query and the 0.7/0.3 score mix.
- **Weighting:** a keyword weight of 0.5 inside RRF did not help (post-hoc), so no query-type weighting.
- **MMR:** it never helped search relevance (−.005 to −.02). Use it only in session-context packing, for diversity, and only if the harness's session-start set shows a benefit; otherwise drop it.
- **Optional later:** EmbeddingGemma-300m (q4, 768 dims) as a server-side upgrade model. It is clearly the strongest at matching meaning (D vector-only .806 vs .670), but runs at about 3 docs/s and needs 0.4–1.6 GB of RAM. Check the Gemma license before shipping it. The `model_id`-per-vector design lets a server re-embed into it later. A local client's offline cache then falls back to FTS-only for that server's projects.
- **Eval harness:** reuse the spike's query-generation method and its four categories, including the D robustness set, which counterweights the keyword bias of LLM-written queries. Record confidence intervals: per-set CIs are about ±.04–.12, so only large differences count.
