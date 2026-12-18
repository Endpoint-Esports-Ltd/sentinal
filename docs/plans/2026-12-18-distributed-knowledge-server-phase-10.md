# Local Retrieval Upgrade

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 2

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Move the local (no-server) memory pipeline onto the Phase 9 retrieval core, so local and server retrieval behave the same and vectors stay compatible for `knowledge push` and the offline cache.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (D4, "Retrieval & performance design").
**Dependencies:** Phase 9

## Scope (from master plan)

- **Migration V16** (SQLite), adding only; existing data is kept:
  - `observation_vectors_v2`: a vec0 table keyed `(observation_id, model_id)` with `dim`/`dtype`, holding one composed vector per observation (plus chunks for long content).
  - An identifier-aware FTS5 column/table.
  - `observation_entities`.
  - On observations: `valid_from`, `invalidated_at`, `superseded_by`, `citations` (JSON), `last_used_at`, `use_count`.
- **Background re-embed** of existing local DBs with the new model, resumable and throttled, through `sentinal memory reembed [--status]`, and started automatically by the sidecar. Search uses the old per-field vectors until coverage reaches 100%, then switches. The old vec0 table is dropped by a later migration only after a release with both.
- **Fix the FTS query first** (task 1, its own commit). Today's AND-of-quoted-terms FTS5 query returns nothing for 70–74% of natural-language queries. Switch it to OR terms with BM25 ranking. This fix alone took FTS from .260 to .834 nDCG in the spike.
- **Search:** the orchestrator uses `rrf` instead of the 0.7/0.3 weights, plus entity boost, `applyFreshness` and validity filtering (invalidated or superseded items are hidden unless asked for).
- **Writes:**
  - Extract entities and record citations (file paths plus a content hash for files the observation cites).
  - Apply the supersession rule.
  - `memory_get`/search hits update `last_used_at`/`use_count` (batched).
- **Restore / session start:** `buildSessionContext` + `renderContextIndex` replace today's restore output for Claude Code (memory-restore, pre-compact) and the OpenCode engine (lifecycle, compaction). Inputs are the git-derived query, a token budget and stale-citation labels. Add regression tests for the output shape on all three targets.
- **Embedding model:** `src/memory/embeddings.ts` delegates to the retrieval-core embedder, loaded with Phase 9's v3 recipe (`deps/hf3`). This phase makes v3 setup **fatal** for vector search, falling back to FTS-only with a doctor warning, where Phase 9 made it non-fatal. `sentinal memory setup` / native-deps provision the new model. `SENTINAL_DISABLE_VECTOR_SEARCH` still works.
- **Proof:** run the Phase 9 eval harness against the local pipeline, compare against the stored MiniLM baseline, and attach the numbers. A regression in any category blocks the phase.
- `sentinal memory reembed` is a memory subcommand dispatched inside `src/memory/cli*.ts`, so `src/cli/index.ts` (Phase 2's in Wave 2) is not touched. Remove `@xenova/transformers` only in a later release, after the old vectors are dropped.
- **Files (owned):** `src/memory/**` except `native-deps.ts`/`setup*.ts` (Phase 9), `src/sidecar/memory-routes.ts`, plus only the restore call sites in `src/hooks/` and `src/opencode/engine/` if their output types change.

- **Carry-over from Phase 9 eval (private corpus, metrics only):**
  - Overall nDCG@10: hybrid .875 vs keyword-only .882.
  - Identifier queries (category B): hybrid .646 vs keyword-only .838.
  - Tune RRF to give the FTS list more weight, or route identifier-shaped queries keyword-first, and gate the change on the eval harness. It must not lose to keyword-only on any category.
  - Add an eval adapter for today's local search, so the .738 baseline can be reproduced.
  - The v3 install retry back-off is 6 h, and the force flag belongs to this phase's CLI.
