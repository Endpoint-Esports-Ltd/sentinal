# Retrieval Core + Eval Harness

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 1

## Summary

**Goal:** Build one pure-TypeScript retrieval core (`src/retrieval/`) that the local sidecar and the knowledge server both use, plus an offline evaluation harness that gates every retrieval choice. The model spike's result fixes the default embedding model.
**Architecture:** `src/retrieval/` holds pure functions (composition, identifier tokens, entities, path normalization, RRF, freshness, MMR, token budget, session context, citations, supersession) and an `Embedder` over `@huggingface/transformers` v3 whose module is **injected** by a loader. The runtime loader for v3 lives in `src/memory/native-deps.ts` and `sentinal memory setup` provisions a separate, self-contained v3 bundle so compiled binaries can load it. `tests/eval/` is an opt-in harness (`bun run eval:retrieval`) with a synthetic frozen corpus, adapters, metrics, bootstrap CIs and a stored baseline.
**Tech Stack:** Bun 1.3.10, TypeScript, `@huggingface/transformers` 3.8.1 (onnxruntime-node 1.21), bun:test, bun:sqlite FTS5 (harness only).
**Context:** See master plan `docs/plans/2026-12-18-distributed-knowledge-server.md` (D4, D11, "Retrieval core API", "Retrieval & performance design", File ownership).
**Dependencies:** None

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

## Loading spike result (2026-12-18, Task 1 of this phase — done during planning)

Scripts in `$TMPDIR/opencode/p9spike/` (not committed). `@huggingface/transformers@3.8.1` added to this worktree.

| Check | Result |
| --- | --- |
| Source run (`bun`, bare import), `pipeline("feature-extraction","Xenova/gte-small",{dtype:"q8",session_options:{intraOpNumThreads:1}})` | ✅ 384-d, 2.6 s incl. first download |
| Compiled binary (`--external @huggingface/transformers`), bare import | ❌ `Cannot find module` (expected) |
| Compiled binary, `import()` of `<deps>/node_modules/@huggingface/transformers/dist/transformers.node.mjs` | ❌ `Cannot find package 'onnxruntime-common'` — a compiled binary does not resolve an external file's own bare imports (same as v2) |
| Compiled binary, `createRequire` anchored in deps | ❌ `Cannot find module` |
| Compiled binary, self-contained `Bun.build` bundle of `dist/transformers.node.mjs` with `sharp` stubbed as `null` | ❌ `Unable to load image processing library.` — v3 throws at import when `sharp` is falsy |
| Same with `sharp` stubbed as a **function that throws** | ✅ macOS arm64, 259 ms load+embed, **with `node_modules` removed** (bundle + `bin/` only) |
| Same, `--target=bun-linux-x64` binary in `oven/bun:1.3.10` (`linux/amd64`, Docker) | ✅ identical vector to 1e-8 across platforms |

**Findings that shape the design:**

1. The v3 bundle needs only `node:` builtins plus `require("../bin/napi-v3/<platform>/<arch>/onnxruntime_binding.node")` — the same layout as v2's bundle. v2 ships onnxruntime-node **1.14**, v3 ships **1.21**; both would claim `<deps>/bin/napi-v3/…/onnxruntime_binding.node`. **v3 is therefore provisioned in its own directory `<deps>/hf3/`** (own `package.json`, `node_modules`, `bundle/`, `bin/`), so the existing v2 path is untouched.
2. `sharp` must be a **truthy** stub (a function that throws "image processing is not available"); the embedder is text-only.
3. **q8 output depends on the batch** (dynamic activation quantization: the same text embedded alone vs in a padded batch of 32 differs, min cosine 0.9984). Single-text inference ran at 34.8 docs/s vs 32.5 docs/s batched (128 mixed-length texts). **The embedder therefore runs one text per inference call**: vectors are deterministic and identical on the sidecar and the server at no throughput cost.
4. onnxruntime-node 1.21's `postinstall` (blocked by `bun add`, run by `npm`) may download CUDA libraries on Linux x64; the npm fallback sets `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.

## Scope

### In Scope

- v3 runtime loader `resolveTransformersV3` (bare import → `<deps>/hf3/bundle/transformers.bundle.mjs`), `nativeDepsStatus({ includeV3 })` (opt-in field; the sidecar's existing hint logic is unchanged).
- `sentinal memory setup` provisions `<deps>/hf3` (pinned version from `package.json`, bun → npm fallback, bundle via bun → esbuild fallback, `bin/` copy, import smoke, freshness meta). v3 failure is **reported but non-fatal** in this phase (nothing loads v3 at runtime until Phases 2/10).
- `--external @huggingface/transformers` in `package.json` `build:cli`, `scripts/release-build.mjs`, `scripts/pre-release.mjs`; a test that every resolved native dep is externalized in all three; the bundle guard forbids `@huggingface/transformers` and `onnxruntime-node` in both OpenCode bundles.
- An opt-in compiled-binary load test (`src/memory/setup-v3.compiled.e2e.ts`) reproducing the spike with the real resolver, setup code and embedder.
- `src/retrieval/`: `models.ts` (registry), `types.ts`, `embedder.ts` (+ `query-cache.ts`, `chunk.ts`), Worker host (`embedder-worker.ts`, `worker-embedder.ts`), `compose.ts`, `identifiers.ts`, `entities.ts`, `paths.ts`, `rrf.ts`, `freshness.ts`, `mmr.ts`, `budget.ts`, `session-context.ts`, `citations.ts`, `supersession.ts`, `index.ts`, purity guard test.
- `tests/eval/`: types/adapter interface, metrics, paired bootstrap, runner + CLI, regression gate, synthetic corpus generator + frozen fixture, a private-corpus importer that writes **outside** the repo, two reference adapters (`fts-identsplit`, `hybrid-gte`), a stored baseline, and the session-start diversify (MMR) measurement.

### Out of Scope

- Switching the sidecar's search/embeddings/migrations to the core (Phase 10) and the server pipeline (Phase 2).
- Removing `@xenova/transformers` (after Phase 10 and a release that ships both).
- EmbeddingGemma support in the embedder (registry lists only supported models; Gemma's `sentence_embedding` output needs `AutoModel`, deferred with the model).
- Committing any part of the spike's private `evalset.json`/`results.json` or real observations.
- Running a Worker inside the compiled binary (needs `bun build --compile` extra entrypoints; Phase 2 owns the server binary wiring). Phase 9 proves the Worker under `bun` from source.

## Context for Implementer

- **Patterns to follow:** resolver chain + injected importer: `src/memory/native-deps.ts:95` (`resolveTransformers`); bundle builder with spawner injection, smoke-before-meta: `src/memory/setup-bundle.ts:157`; setup orchestration, lock, fast no-op: `src/memory/setup.ts:198`; test style with fake spawners: `src/memory/setup-bundle.test.ts`, `src/memory/setup.test.ts`.
- **Freshness semantics today:** `src/memory/search/freshness.ts:31` — `(base + recencyBoost) * max(quality, 0.1)`, recency window 90 days (`SEARCH_CONSTANTS.RECENCY_WINDOW_MS`), boost ≤ 0.1. That additive boost assumes base scores in 0..1; RRF scores are ≈ 0.016–0.033, so the core applies the same two factors **multiplicatively** (see Task 8).
- **Token estimate:** `SENTINAL_BYTES_PER_TOKEN` (default 3) in `src/sessions/context.ts:24,104`. The core's `estimateTokens(text, {bytesPerToken})` reads the env var only in its default parameter and counts UTF-8 bytes.
- **Spike harness method** (read-only, private): FTS5 tables `f(title, content, tags)` and `g(title, content, tags, idents)`, `identSplit` (camelCase, `_./-` splits), OR-queries over stop-worded terms, RRF k=60, metrics R@5/10, MRR@10, nDCG@10 gain `2^g−1`, 1000× paired bootstrap seeded LCG. Reimplement — do not copy any data.
- **Gotchas:** the compiled binary cannot resolve an external file's bare imports; `sharp` stub must be truthy; q8 is batch-dependent (embed one text per call); `tests/**` is not in the root `tsconfig.json` (`include: src/**`) — type-check harness files with `bunx tsc --noEmit -p tests/eval/tsconfig.json` (new, extends root); `.e2e.ts` files are not discovered by default `bun test` (run by explicit path).
- **Domain:** "observation" = one memory row (`type`, `title`, `content`, `filePaths`, `tags`, `timestamp`, `qualityScore`, `metadata`). The core defines its own structural `RetrievalObservation` and imports nothing from `src/memory`.

## Deviations from the master contract (reported to the coordinator; the master plan is not edited by this phase)

- `embedDocuments(texts): Promise<Float32Array[][]>` — chunk vectors per document (1–4), because chunk max-pooling (spike decision) needs them. `embedQueries(texts): Promise<Float32Array[]>`.
- `buildSessionContext(lists, budget)` accepts a number (contract) or `{budgetTokens, diversify, lambda, vectors, maxItems}`.
- `normalizePaths(text, {repoRoot | repoRoots, home})` — `repoRoots` adds the "any checkout or worktree" case; `repoRoot` stays accepted.
- The OpenCode plugin bundles must never import `src/retrieval/embedder*` (they stay free of `@huggingface/transformers`; guarded by `target-assets.test.ts`). `scripts/build-opencode.mjs` is unchanged.
- Loading the Worker's loader module by file URL is proven only under `bun` from source; Phase 2 must verify it inside its compiled server binary.

## Assumptions

- Phases 2 and 10 accept `embedDocuments(texts): Promise<Float32Array[][]>` (chunks per document, ≤ 4) — the master contract names the method but not its return shape; chunk max-pooling needs per-chunk vectors — Tasks 5, 11.
- Provisioning v3 in `<deps>/hf3` is acceptable to Phase 10 (it calls `resolveTransformersV3`) — supported by spike finding 1 — Tasks 1, 2.
- A v3 setup failure must not flip `runMemorySetup().ok` to false in this phase, because nothing consumes v3 yet and offline users would otherwise see "setup incomplete" — Task 2.
- The harness's synthetic corpus can stand in for the private one for regression gating; absolute numbers will differ from the spike — Tasks 10, 11.

## Testing Strategy

- **Unit (default `bun test`):** every `src/retrieval` module with fake transformers modules (no model download); setup/native-deps with fake spawners/importers; harness metrics/bootstrap/runner with fake adapters; generator determinism + privacy scan of the frozen fixture.
- **Opt-in:** `bun test ./src/memory/setup-v3.compiled.e2e.ts` (network, builds a compiled binary); `bun run eval:retrieval` (downloads gte-small once into the models cache).
- **Manual:** spike (done) on macOS arm64 + Linux x64 Docker.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| v3 setup doubles deps size/time (onnxruntime-web, 1.21 binaries) | High | Low | Separate dir, fresh-meta fast path; non-fatal |
| A future sidecar loads v2 and v3 onnxruntime in one process | Low | Med | Phase 10 replaces v2 at runtime (re-embed); documented here |
| Harness on synthetic data is optimistic/unrepresentative | Med | Med | Private-corpus importer for maintainers' local runs; CIs reported; regression gate is relative |
| Model download in eval/e2e flakes | Med | Low | Both opt-in; cache dir reused |

## Pre-Mortem

_Assume this plan failed. Most likely internal reasons:_

1. **The real setup code produces a bundle that the compiled binary still cannot load** (Task 2/3) → Trigger: `setup-v3.compiled.e2e.ts` fails although the hand spike passed (e.g. bundle path or bin copy differs).
2. **Chunking via tokenizer decode changes text and hurts recall** (Task 5) → Trigger: hybrid adapter nDCG on the synthetic set is lower with chunking than truncation, or decode round-trip test shows lost identifiers.
3. **Purity guard is bypassed transitively** (Task 9) → Trigger: guard only scans direct imports while `index.ts` reaches `src/memory` through a helper.

## Execution Waves

Tasks are executed sequentially by one worker; waves document the dependency order and keep same-wave files disjoint.

**Wave 1** — pure foundations: Task 4 (models/types), Task 7 (text functions).
**Wave 2** — Task 1 (loader/externals, needs the v3 type from 4), Task 5 (embedder, depends on 4), Task 8 (ranking, depends on 4, 7).
**Wave 3** — Task 2 (setup v3, depends on 1), Task 6 (worker, depends on 5), Task 9 (validity + barrel + purity, depends on 5, 7, 8), Task 10 (harness core; `package.json` after Task 1).
**Wave 4** — Task 3 (compiled e2e, depends on 2, 5), Task 11 (corpus, adapters, baseline; depends on 9, 10).

## Goal Verification

### Truths

1. `src/memory/native-deps.ts` exports `resolveTransformersV3` and resolves `hf3/bundle/transformers.bundle.mjs` (grep).
2. `package.json` `build:cli`, `scripts/release-build.mjs` and `scripts/pre-release.mjs` each contain `--external @huggingface/transformers` (grep; asserted by `native-deps.test.ts`).
3. `bun test src/retrieval tests/eval src/memory src/cli/target-assets.test.ts` passes, including `src/retrieval/purity.test.ts`.
4. `bun test ./src/memory/setup-v3.compiled.e2e.ts` prints a 384-dim embedding from a compiled binary with the deps `node_modules` removed.
5. `bun run eval:retrieval` writes `tests/eval/out/<run>.json` with per-category Recall@5/10, MRR@10, nDCG@10 and CIs, and exits non-zero when a category regresses past the threshold (unit-tested with a fake adapter).
6. `tests/eval/fixtures/synthetic-v1.json` contains no `/Users/`, `/home/` or email-like strings (privacy test).
7. `src/retrieval/models.ts` default model is `Xenova/gte-small` / `q8` / 384 / mean.

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `src/memory/native-deps.ts` | v3 loader | `resolveTransformersV3`, `HF3_DIR_NAME`, `TransformersV3Module` |
| `src/memory/setup-v3.ts` | v3 provisioning | `provisionTransformersV3`, `isV3BundleFresh` |
| `src/retrieval/models.ts` | model registry | `MODELS`, `DEFAULT_MODEL`, `getModel` |
| `src/retrieval/embedder.ts` | Embedder | `createEmbedder`, `Embedder` |
| `src/retrieval/worker-embedder.ts` | Worker proxy | `createWorkerEmbedder` |
| `src/retrieval/index.ts` | public API | contract functions |
| `tests/eval/run.ts` | harness CLI | — |
| `tests/eval/fixtures/synthetic-v1.json` | frozen corpus | — |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `src/memory/setup.ts` | `src/memory/setup-v3.ts` | setup flow | `provisionTransformersV3` |
| `src/retrieval/embedder.ts` | injected loader | `loader()` | `opts\.loader` |
| `tests/eval/adapters/hybrid-gte.ts` | `src/memory/native-deps.ts` | real loader | `resolveTransformersV3` |
| `package.json` | `tests/eval/run.ts` | script | `eval:retrieval` |

## Reusable v3 bundle recipe (for Phases 2 and 7)

The server and its Docker image must load `@huggingface/transformers` v3 exactly as the local setup
does. The recipe is exported from `src/memory/setup-v3.ts`:

1. Install into its own directory (`<deps>/hf3/`, own `package.json` `{private: true}`):
   `bun add @huggingface/transformers@3.8.1` (npm fallback: `npm install --prefix <hf3> …` with
   `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`).
2. Bundle `node_modules/@huggingface/transformers/dist/transformers.node.mjs` into ONE ESM file with
   `bun <V3_BUN_BUILD_SCRIPT> <hf3Dir> <hf3Dir>/bundle/transformers.bundle.mjs` — `Bun.build`,
   `target: node`, `format: esm`, `sharp` resolved to `V3_SHARP_STUB` (a function that **throws**;
   a null stub makes v3 throw "Unable to load image processing library." at import). esbuild
   fallback: `--bundle --format=esm --platform=node --alias:sharp=<stub> --external:*.node` plus a
   `createRequire` banner.
3. Copy `node_modules/onnxruntime-node/bin` to `<hf3Dir>/bin` (the bundle requires
   `../bin/napi-v3/<platform>/<arch>/onnxruntime_binding.node`); `node_modules` may then be deleted.
4. Load with `import(pathToFileURL(bundle).href)` (`resolveTransformersV3`), and externalize
   `@huggingface/transformers` in every `bun build --compile`.

Verified: macOS arm64 compiled binary (Task 3 e2e) and Linux x64 (Docker, spike).

## Review fixes (spec-reviewer, 2026-12-18)

- `provisionTransformersV3` deletes the old bundle meta before rebuilding, so a failed re-provision of
  the same version can no longer be reported fresh (test added).
- `SetupSpawner` gained an optional `env`, forwarded by `runMemorySetup`'s v3 step (CUDA skip reaches
  injected spawners); the v3 step moved to `runV3Step` in `setup-v3.ts` (`setup.ts` ≤ 400 lines).
- The bundle smoke check imports a JSON-quoted file URL (quotes / Windows paths are safe).
- `EmbedderUnavailableError` quotes the loader's reasons (`loaderErrors` option, or a thrown loader).
- The regression gate fails when baseline queries are missing from a run (`Comparison.missing`).

## Coordinator decisions (2026-12-18)

Plan approved; the four contract deviations are accepted and the coordinator updates the master
contract and the Phase 2/7/10 stubs. `@xenova/transformers` v2 stays the active local-memory
embedder in this phase — v3 is used only by `src/retrieval` and the eval harness until Phase 10.
Private-corpus results are reported to the coordinator only, never committed.

## Progress Tracking

- [x] Task 4: Model registry + core types (Wave 1)
- [x] Task 7: Text functions (compose, identifiers, entities, paths) (Wave 1)
- [x] Task 1: v3 loader, build externals, bundle guard (Wave 2)
- [x] Task 5: Embedder (prefixes, dtype, threads, LRU, chunking, warmup) (Wave 2)
- [x] Task 8: Ranking (rrf, freshness, mmr, budget, session context) (Wave 2)
- [x] Task 2: `memory setup` provisions v3 (Wave 3)
- [x] Task 6: Worker host for the embedder (Wave 3)
- [x] Task 9: Citations, supersession, barrel, purity guard (Wave 3)
- [x] Task 10: Eval harness core (Wave 3)
- [x] Task 3: Compiled-binary load e2e (Wave 4)
- [x] Task 11: Synthetic corpus, adapters, baseline, MMR decision (Wave 4)

**Total Tasks:** 11 | **Completed:** 11 | **Remaining:** 0

## Implementation Tasks

### Task 1: v3 loader, build externals, bundle guard

**Objective:** Resolve `@huggingface/transformers` v3 at runtime from source and from compiled binaries; externalize it in every compile.
**Dependencies:** Task 4 (`TransformersV3Module` type)
**Wave:** 2

**Files:**

- Modify: `src/memory/native-deps.ts`, `src/memory/native-deps.test.ts`
- Modify: `package.json` (`build:cli` externals; dependency added in the spike, pinned exactly `3.8.1`), `bun.lock`
- Modify: `scripts/release-build.mjs`, `scripts/pre-release.mjs`
- Modify: `src/cli/target-assets.test.ts`

**Key Decisions / Notes:**

- `HF3_DIR_NAME = "hf3"`, `HF3_BUNDLE_REL_PATH = join("hf3","bundle","transformers.bundle.mjs")`. `resolveTransformersV3(opts)`: bare import → bundle → `null` with errors (no node_modules/createRequire fallbacks — spike-disproven).
- `TransformersV3Module` is defined in `src/retrieval/types.ts` (Task 4 — pure, type-only) and **imported by** `native-deps.ts` (memory → retrieval is allowed; the reverse is forbidden by the purity guard). Minimal structural type: `pipeline(task, model, {dtype, session_options, local_files_only?})`, `env: {cacheDir, allowRemoteModels, allowLocalModels, localModelPath, useBrowserCache}`.
- `nativeDepsStatus(opts & {includeV3?: boolean})` adds `transformersV3?: boolean` only when asked; `hint` unchanged (xenova + sqlite-vec).
- Externals test: parse `package.json` `build:cli`, read both scripts; each must contain `--external <x>` for `@xenova/transformers`, `@huggingface/transformers`, `sqlite-vec`.
- Bundle guard: add `@huggingface/transformers`, `onnxruntime-node` to `FORBIDDEN_SPECIFIERS`.

**Definition of Done:**

- [x] `resolveTransformersV3` tests: bare-import success; bundle fallback with injected importer; null + errors when neither exists
- [x] Externals test passes and fails if one script lacks the flag
- [x] `bun test src/memory/native-deps.test.ts src/cli/target-assets.test.ts` passes; tsc clean

**Verify:** `bun test src/memory/native-deps.test.ts src/cli/target-assets.test.ts`

### Task 2: `memory setup` provisions v3

**Objective:** `sentinal memory setup` installs v3 into `<deps>/hf3`, bundles it, copies `bin/`, smokes it and records freshness.
**Dependencies:** Task 1
**Wave:** 3

**Files:**

- Create: `src/memory/setup-v3.ts`, `src/memory/setup-v3.test.ts`
- Modify: `src/memory/setup.ts`, `src/memory/setup.test.ts`

**Key Decisions / Notes:**

- `provisionTransformersV3({depsDir, spawner, version, skipSmoke})` → `{ok, report[]}`: write `<deps>/hf3/package.json`; `bun add @huggingface/transformers@<pin>` (cwd hf3) → npm fallback with env `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`; Bun.build script (entry `dist/transformers.node.mjs`, truthy throwing sharp stub) → `npx esbuild` fallback (`--alias:sharp=<stub>` exporting a throwing function, `--external:*.node`, createRequire banner); copy `node_modules/onnxruntime-node/bin` → `hf3/bin`; smoke `import(bundle).then(m => m.pipeline ? 0 : 1)`; meta `{transformersVersion, builtAt, bundler}` only after smoke.
- `isV3BundleFresh(depsDir)`: bundle + meta exist and meta version == installed version.
- `readPinnedVersions()` gains `transformersV3` (from `dependencies["@huggingface/transformers"]`), with a hardcoded fallback `TRANSFORMERS_V3_VERSION = "3.8.1"` when `package.json` is unreadable (compiled binary) — never an unpinned install. `package.json` pins the exact version `3.8.1` (no caret); a test asserts the constant equals `package.json`'s pin.
- **Offline back-off:** a failed v3 provisioning writes `<deps>/hf3/.failed.json` `{version, at}`; the next setup skips v3 (reports the minutes left and the file to delete) for **6 h** (`V3_BACKOFF_MS`) unless `forceV3` is passed. *Implementation note:* `src/memory/cli.ts` belongs to Phase 10, so the explicit CLI does not pass `forceV3` yet — hence 6 h rather than 24 h; Phase 10 wires `--force`. The v2 path is unaffected.
- `runMemorySetup`: fast path requires v2 fresh **and** v3 fresh; when only v3 is stale it provisions v3 alone (under the lock). Report lines `@huggingface/transformers: OK|MISSING (optional until the retrieval upgrade)`. `ok` unchanged (v2 + sqlite-vec). The spawner type is extended with an optional `env` (default spawners pass it through).

**Definition of Done:**

- [x] Fake-spawner tests: bun path, npm fallback carries the CUDA-skip env, esbuild fallback args, bin copy, smoke failure leaves no meta, freshness
- [x] Setup tests: v3-only re-provision path, fast path untouched when both fresh, `ok` independent of v3
- [x] Pin fallback `3.8.1` used when package.json is unreadable and equals package.json's pin; failure back-off skips v3 for 6 h unless `forceV3`
- [x] `bun test src/memory/setup*.test.ts` passes

**Verify:** `bun test src/memory/setup.test.ts src/memory/setup-v3.test.ts src/memory/setup-bundle.test.ts`

### Task 3: Compiled-binary load e2e

**Objective:** Reproduce the loading spike with the real code: provision a temp deps dir via `provisionTransformersV3`, compile a tiny entry that calls `resolveTransformersV3` + `createEmbedder`, remove `hf3/node_modules`, run it, assert a 384-d normalized vector.
**Dependencies:** Tasks 2, 5
**Wave:** 4

**Files:**

- Create: `src/memory/setup-v3.compiled.e2e.ts` (+ a fixture entry written to a temp dir at test time)

**Key Decisions / Notes:** Opt-in (`.e2e.ts`, network); `skipIf` without network-capable `bun`. Uses a temp `SENTINAL_HOME`, never `~/.sentinal`. Records load ms in the test output.

**Definition of Done:**

- [x] `bun test ./src/memory/setup-v3.compiled.e2e.ts` passes on macOS arm64; Linux x64 recorded via the spike (Docker)

**Verify:** `bun test ./src/memory/setup-v3.compiled.e2e.ts`

### Task 4: Model registry + core types

**Objective:** One registry of supported embedding models and the core's structural types.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/retrieval/models.ts`, `src/retrieval/models.test.ts`, `src/retrieval/types.ts`

**Key Decisions / Notes:**

- `ModelSpec {id, key, dim, pooling: "mean"|"cls", normalize: true, queryPrefix, documentPrefix, maxTokens, dtype, supportedDtypes}`. Entries: `Xenova/gte-small` (default, q8, 384, mean, no prefixes, 512) and `Xenova/all-MiniLM-L6-v2` (legacy, fp32 default, 384, mean, 512) so Phase 10 can describe existing vectors.
- `vectorModelKey(spec, dtype)` = `"<id>|<dtype>|<dim>"` for `model_id` columns.
- `TransformersV3Module` (structural, type-only): `pipeline(task, model, {dtype, session_options})` → callable with `.tokenizer` and `.dispose?()`; `env {cacheDir, allowRemoteModels, allowLocalModels, localModelPath, useBrowserCache}`. `TransformersLoader = () => Promise<TransformersV3Module | null>`.
- `RetrievalObservation {id, type, title, content, filePaths, tags, timestamp, qualityScore?, lastUsedAt?, useCount?, invalidatedAt?, supersededBy?, shared?, author?}`.

**Definition of Done:**

- [x] `getModel` throws for unknown id; default matches the spike decision; dtype validation

**Verify:** `bun test src/retrieval/models.test.ts`

### Task 5: Embedder

**Objective:** `createEmbedder({model, dtype, loader, cacheDir, localModelPath, allowRemoteModels, intraOpNumThreads, queryCacheSize, maxChunks})` returning `Embedder {id, dim, dtype, embedQueries, embedDocuments, warmup, close}`.
**Dependencies:** Task 4
**Wave:** 2

**Files:**

- Create: `src/retrieval/embedder.ts`, `src/retrieval/embedder.test.ts`, `src/retrieval/query-cache.ts`, `src/retrieval/query-cache.test.ts`, `src/retrieval/chunk.ts`, `src/retrieval/chunk.test.ts`

**Key Decisions / Notes:**

- Lazy single init (shared promise); `loader()` returning `null` → `EmbedderUnavailableError` with the loader's message; sets `env.cacheDir` / `allowRemoteModels` / `localModelPath` before `pipeline("feature-extraction", id, {dtype, session_options: {intraOpNumThreads, interOpNumThreads: 1}})`.
- One text per inference call (spike finding 3). Pooling/normalize from the spec; output dim checked against `spec.dim`.
- `embedQueries(texts)`: prefix → LRU (`model|dtype|normalized text`, normalization = NFC + trim + collapse whitespace) → `Float32Array[]`.
- `embedDocuments(texts)`: prefix, `chunkByTokens(text, tokenizer, maxTokens - 2 - prefixTokens, maxChunks = 4)` using `tokenizer.encode(..., {add_special_tokens:false})` windows decoded back with `skip_special_tokens`; returns `Float32Array[][]`. Short text → exactly one chunk, the original text (no decode round-trip).
- `warmup()` embeds one fixed query (bypassing the LRU) and resolves to `{loadMs}`.

**Definition of Done:**

- [x] Fake module tests: prefixes applied, dtype + thread options passed, cache hit avoids pipeline call, unavailable loader error, dim mismatch error, long text → ≤ 4 chunks, short text untouched, one inference call per text
- [x] LRU eviction order test

**Verify:** `bun test src/retrieval/embedder.test.ts src/retrieval/query-cache.test.ts src/retrieval/chunk.test.ts`

### Task 6: Worker host for the embedder

**Objective:** Run the embedder in a Bun `Worker` and expose the same `Embedder` interface on the main thread.
**Dependencies:** Task 5
**Wave:** 3

**Files:**

- Create: `src/retrieval/embedder-worker.ts`, `src/retrieval/worker-embedder.ts`, `src/retrieval/worker-embedder.test.ts`, `src/retrieval/__fixtures__/fake-transformers-loader.ts`

**Key Decisions / Notes:** Worker receives `{modelId, dtype, options, loaderModule}` via `postMessage` init; `loaderModule` is a file URL of a module exporting `loadTransformers()` (the sidecar/server pass the real loader module; tests pass the fake). Request/response by id; errors serialized; `close()` terminates. Query LRU lives on the main thread.

**Definition of Done:**

- [x] Test spawns a real Worker with the fake loader: queries/documents round-trip, warmup, error propagation, terminate

**Verify:** `bun test src/retrieval/worker-embedder.test.ts`

### Task 7: Text functions

**Objective:** `composeEmbeddingText`, `identifierTokens`, `extractEntities`, `normalizePaths`.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/retrieval/compose.ts`, `src/retrieval/identifiers.ts`, `src/retrieval/entities.ts`, `src/retrieval/paths.ts` (+ `.test.ts` each)

**Key Decisions / Notes:**

- `composeEmbeddingText(obs)` = `` `${type} | ${title} | tags: ${tags.join(", ")} | files: ${basenames.join(", ")}\n${content}` `` (spike variant ii).
- `identifierTokens(text)`: tokens containing camelCase, `_`, `.`, `/`, `-` → lowercase split parts (camel `fooBarBaz`→`foo bar baz`, acronyms `HTTPServer`→`http server`), plus the whole identifier lowercased; deduped, order-preserving. Also `ftsOrQuery(query)` helper: stop-worded terms + identifier parts, quoted, joined by ` OR ` (spike `ftsIdent`).
- `extractEntities(obs)` → `{kind: "file"|"dir"|"symbol"|"package", value}[]` deterministic: file paths (from `filePaths` + path-like tokens in content), parent dirs (up to 2 levels), symbols (camelCase/PascalCase/snake_case ≥ 4 chars, backticked identifiers), packages (`@scope/name`, `from "x"` specifiers). Sorted + deduped.
- `normalizePaths(text, {repoRoots: string[], home})`: replaces absolute paths under any repo root (also the `/private/var` ↔ `/var` and `\`-separated forms, case-insensitive drive letters on Windows) with repo-relative paths, then `home` prefix → `~`. Idempotent. The master contract's `{repoRoot}` is accepted as an alias for a single root.

**Definition of Done:**

- [x] Tables of cases for macOS, Linux, Windows, `/private/var`, idempotence, paths embedded in prose/backticks, no partial-prefix match (`/repo-other`)
- [x] Entity extraction deterministic order; identifier splits per spike

**Verify:** `bun test src/retrieval/compose.test.ts src/retrieval/identifiers.test.ts src/retrieval/entities.test.ts src/retrieval/paths.test.ts`

### Task 8: Ranking

**Objective:** `rrf`, `applyFreshness`, `mmr`, `estimateTokens`/`packToBudget`, `buildSessionContext`, `renderContextIndex`.
**Dependencies:** Tasks 4, 7
**Wave:** 2

**Files:**

- Create: `src/retrieval/rrf.ts`, `src/retrieval/freshness.ts`, `src/retrieval/mmr.ts`, `src/retrieval/budget.ts`, `src/retrieval/session-context.ts` (+ `.test.ts` each)

**Key Decisions / Notes:**

- `rrf(lists: Id[][], {k=60, weights?})` → `{id, score}[]` sorted desc, ties by first appearance.
- `applyFreshness(score, obs, now, opts?)` — purely multiplicative, so it is scale-free and works on RRF scores (≈0.016–0.033) and on 0..1 scores alike:
  `score × (1 + 0.1 × recencyFactor) × (1 + useBonus) × max(0.1, quality × decay × validity)` where
  `recencyFactor = max(0, 1 − age/90 d)` (age from `timestamp`; today's window and 0.1 boost),
  `useBonus = min(0.2, 0.05 × log2(1 + useCount))` (`useCount` missing → 0),
  `quality = qualityScore ?? 1`, `decay = 0.5^(idle / 180 d)` with `idle = now − max(lastUsedAt ?? timestamp, timestamp)` (search-time only — never written back),
  `validity = 0.25` when `invalidatedAt` ≤ now or `supersededBy` is set, else 1. All constants are options.
- `mmr(candidates {id, score, vector}, {lambda=0.7, k})` with min-max-normalized relevance (spike method).
- `estimateTokens(text, {bytesPerToken = env SENTINAL_BYTES_PER_TOKEN ?? 3})` = ceil(UTF-8 bytes / bpt); `packToBudget(items {id, text}, tokens)` greedy in order, skipping items that don't fit, returns `{items, usedTokens}`.
- `buildSessionContext({core, recent, hybrid, entityHits}, budget)` — `budget` is the master contract's token number **or** an options object `{budgetTokens, diversify=false, lambda, vectors?, maxItems})`: core items are **pinned first** in caller order; RRF over `recent`, `hybrid` and `entityHits` (core ids excluded), dedupe, optional MMR on the fused tail, pack by rendered line cost; `renderContextIndex(items)` one line per item: `#<id> [<type>] <title> (<age/author when present>)` + header telling the agent to use `memory_get`.

**Definition of Done:**

- [x] Unit tables for each; freshness parity cases documented vs `src/memory/search/freshness.ts` ordering; budget never exceeded

**Verify:** `bun test src/retrieval/rrf.test.ts src/retrieval/freshness.test.ts src/retrieval/mmr.test.ts src/retrieval/budget.test.ts src/retrieval/session-context.test.ts`

### Task 9: Citations, supersession, barrel, purity guard

**Objective:** `checkCitation`, `isSupersededBy`/`findSuperseded`, `src/retrieval/index.ts`, and a transitive purity test.
**Dependencies:** Tasks 5, 7, 8
**Wave:** 3

**Files:**

- Create: `src/retrieval/citations.ts`, `src/retrieval/supersession.ts`, `src/retrieval/index.ts`, `src/retrieval/purity.test.ts` (+ tests for citations/supersession)

**Key Decisions / Notes:**

- `checkCitation({path, lines?, contentHash}, readFile)` → `"fresh"|"stale"|"missing"`; hash = sha256 hex of the cited line range (or file) via `node:crypto`; `citationHash(text)` exported.
- Supersession: same type, ≥ 1 shared file path, normalized-title similarity ≥ 0.85 (token Jaccard after lowercasing/number-masking); newer supersedes older; never across types.
- Purity: walk relative imports from every non-test `src/retrieval/**/*.ts` transitively; fail on `bun:sqlite`, `pg`, `postgres`, `Bun.SQL`/`new SQL(`, `@xenova/transformers`, `@huggingface/transformers` static imports, and any `src/memory`, `src/sidecar`, `src/knowledge` file except `src/memory/sanitize.ts` and `src/memory/dedupe-signature.ts`.

**Definition of Done:**

- [x] Purity test passes and is proven to fail on an injected offending fixture (test of the checker function with a temp dir)

**Verify:** `bun test src/retrieval/`

### Task 10: Eval harness core

**Objective:** Adapter interface, metrics, bootstrap, runner, regression gate, CLI and `eval:retrieval` script.
**Dependencies:** None (uses only its own types)
**Wave:** 3

**Files:**

- Create: `tests/eval/types.ts`, `tests/eval/metrics.ts`, `tests/eval/bootstrap.ts`, `tests/eval/runner.ts`, `tests/eval/run.ts`, `tests/eval/tsconfig.json`, `tests/eval/README.md`, `tests/eval/metrics.test.ts`, `tests/eval/bootstrap.test.ts`, `tests/eval/runner.test.ts`
- Modify: `package.json` (`eval:retrieval`)
- Create: `tests/eval/.gitignore` (`out/`)

**Key Decisions / Notes:**

- `EvalCorpus {version, observations: EvalObservation[], queries: EvalQuery[] (set A|B|C|D, query, rel: Record<id, grade>), sessions: SessionStartCase[] (context {branch, plan, task, changedFiles, lastPrompt}, rel)}`.
- `RetrievalAdapter {name, index(obs), search(query, k), sessionContext?(case, budget, {diversify}), close?}`.
- Metrics per spike: Recall@k = hits/min(|rel|,k), MRR@10, nDCG@10 with gain `2^g−1`; "all" = A+B+C; D reported separately. Session-start: recall@packed + injected tokens.
- Paired bootstrap: 1000 resamples, seeded LCG, 95% CI of the per-query difference vs baseline.
- **Baseline privacy:** `--update-baseline` is refused unless the corpus file lies under `tests/eval/fixtures/`; baselines store only query ids, sets and per-query metric numbers — never query or observation text. Runs on an external (private) corpus write results only to `--out` (default `$SENTINAL_HOME/eval/`), and `tests/eval/out/` is gitignored and receives no query text either.
- Gate: fail (exit 1) when a category's mean nDCG@10 drops by more than `--max-drop` (default 0.03) **and** its CI upper bound < 0. `--update-baseline` writes `tests/eval/baselines/<corpus>.<adapter>.json` (per-query metrics).
- Output `tests/eval/out/<timestamp>-<adapter>.json`.

**Definition of Done:**

- [x] Metric math tested on hand-computed cases; bootstrap deterministic; runner + gate tested with fake adapters (pass, significant regression → fail, small drop → pass)

**Verify:** `bun test tests/eval/`

### Task 11: Synthetic corpus, adapters, baseline, MMR decision

**Objective:** A frozen synthetic corpus built by a seeded generator, a private-corpus importer, two reference adapters, a committed baseline, and the measured diversify decision.
**Dependencies:** Tasks 9, 10
**Wave:** 4

**Files:**

- Create: `tests/eval/corpus/generate-synthetic.ts`, `tests/eval/corpus/topics.ts`, `tests/eval/corpus/from-memory-db.ts`, `tests/eval/corpus/corpus.test.ts`, `tests/eval/fixtures/synthetic-v1.json`
- Create: `tests/eval/adapters/fts-identsplit.ts`, `tests/eval/adapters/hybrid-gte.ts`, `tests/eval/adapters/adapters.test.ts`
- Create: `tests/eval/baselines/synthetic-v1.hybrid-gte.json`, `tests/eval/baselines/synthetic-v1.fts-identsplit.json`

**Key Decisions / Notes:**

- Generator: ~30 hand-written synthetic topics (fictional modules, identifiers, file paths under fictional repos, error lines, synonym sets). Seeded; emits ~600 observations (type mix incl. auto-captured error/fix pairs and near-duplicate titles, timestamps spread over 180 days, some `shared`) and query sets mirroring the spike: A paraphrase (synonym templates), B `<identifier> <intent>` (all containing docs relevant), C first error line (source=2, linked fix within 1 h sharing a file =1), D no-shared-words (synonym-only) re-phrasings, plus ~30 session-start cases. Test: regenerating equals the frozen file; privacy scan (no `/Users/`, `/home/`, `C:\Users`, emails, `dcap_`/token-like strings).
- `from-memory-db.ts <memory.db> --out <path>` builds B/C/session sets automatically (spike method) and A/D from optional TSVs; **refuses an `--out` inside the repo**.
- `fts-identsplit`: bun:sqlite `:memory:` FTS5 with the identifier column, OR-query via `ftsOrQuery`. `hybrid-gte`: `createEmbedder` with `resolveTransformersV3`, composed vectors with chunk max-pool, exact cosine top-50, RRF with fts-identsplit top-50; `sessionContext` via `buildSessionContext` (diversify on/off).
- Run once to write baselines; record the A/B/C/D numbers and the diversify on/off session-start result in this plan; set the core default `diversify=false` unless it shows a gain beyond the CI.

**Definition of Done:**

- [x] Corpus test (determinism + privacy) passes in default `bun test`; adapter test runs fts-identsplit on a tiny corpus (no model)
- [x] `bun run eval:retrieval --adapter hybrid-gte` passes against the committed baseline; results recorded below

**Verify:** `bun test tests/eval/ && bun run eval:retrieval`

#### Results (2026-12-18, macOS arm64, synthetic-v1: 600 observations, 30 fictional topics)

| Adapter        | A nDCG@10 | B     | C     | all (A+B+C) | D (separate) | Session recall (plain / MMR) |
| -------------- | --------- | ----- | ----- | ----------- | ------------ | ---------------------------- |
| fts-identsplit | 0.265     | 0.991 | 0.955 | 0.737       | 0.033        | 0.758 / 0.758 (no vectors)   |
| hybrid-gte     | 0.496     | 0.950 | 0.958 | **0.802**   | **0.273**    | 0.775 / 0.758                |

- Same shape as the spike on real data: keywords carry identifiers (B) and errors (C), vectors carry
  paraphrases (A) and no-shared-word queries (D); the hybrid wins overall. The synthetic A set is
  harder than the spike's (short anchors among near-duplicate noise), so absolute numbers differ.
- hybrid-gte indexes 600 observations and runs 210 queries in ~11 s; a rerun is bit-identical
  (gate Δ 0.000), confirming the one-text-per-inference determinism decision.
- **MMR decision:** diversify on vs off for session context: Δ recall −0.017, 95% CI [−0.042, 0.000]
  — no gain. **`diversify` stays `false`** by default in `buildSessionContext`.
- Baselines committed: `tests/eval/baselines/synthetic-v1.{hybrid-gte,fts-identsplit}.json`
  (query ids, sets and per-query numbers only).

#### Implementation notes

- Session-start budget in the harness: 500 tokens (≈ 15–20 index lines), so ranking matters; the
  adapters build lists with `recent` 10, `hybrid` 20, `entityHits` 20 and an **empty `core`** —
  pinned items do not depend on the session and would cost every adapter the same budget.
- The synthetic topics live in `tests/eval/corpus/topics-{a,b,c}.ts` (split for the 600-line limit).
- `from-memory-db.ts` derives B without the spike's "one query per source observation" rule (an
  observation may yield several identifiers); relevance per identifier is unchanged.
- `hybrid-gte` downloads the model into `SENTINAL_EVAL_MODEL_CACHE` (default `$SENTINAL_HOME/models`).
- Task 3 result: `bun test ./src/memory/setup-v3.compiled.e2e.ts` passed on macOS arm64 — bare import
  fails inside the binary (`/$bunfs/root/…`), the provisioned bundle loads; warmup 191 ms with a warm
  model cache. Linux x64 is covered by the Docker spike above.
