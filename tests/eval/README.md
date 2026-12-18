# Retrieval eval harness

Measures how well a retrieval pipeline finds the right observations. Every
change to `src/retrieval` or to a search path (the local sidecar, the
knowledge server) must run it.

```bash
bun run eval:retrieval                          # hybrid-gte vs its baseline
bun run eval:retrieval --adapter fts-identsplit # keyword-only reference
bun run eval:retrieval --update-baseline        # after an intended change
bun run eval:retrieval --adapter local-sidecar --against fts-identsplit  # the local gate
bun test tests/eval/                            # harness, corpus and adapter tests
```

## Pieces

| File                           | Role                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| `types.ts`                     | `EvalCorpus`, `RetrievalAdapter`, result/baseline shapes                 |
| `metrics.ts`                   | R@5, R@10, MRR@10, nDCG@10 (gain 2^g − 1); "all" = A+B+C, D separate     |
| `bootstrap.ts`                 | Paired bootstrap, 1000 resamples, seeded LCG, 95% interval               |
| `runner.ts`                    | `runEval`, `compareToBaseline` (the gate), `assertBaselineCorpus`        |
| `run.ts`                       | The CLI behind `eval:retrieval`                                          |
| `corpus/generate-synthetic.ts` | Seeded generator for `fixtures/synthetic-v1.json` (fictional topics)     |
| `corpus/from-memory-db.ts`     | Builds a PRIVATE corpus from a real `memory.db` (written outside repo)   |
| `adapters/*.ts`                | `fts-identsplit` (FTS5 + identifier splitting), `hybrid-gte` (FTS + gte) |
| `adapters/local-sidecar.ts`    | The real `src/memory` pipeline (store, re-embed, fusion search, restore) |
| `adapters/local-legacy*.ts`    | Pre-Phase-10 local search, frozen as a reference                         |
| `baselines/`                   | Committed per-query metrics: query ids and numbers only                  |

## Query sets

- **A** — paraphrases of an observation's topic.
- **B** — `<identifier> <intent>`; every observation mentioning the identifier is relevant.
- **C** — the first line of an error; the error observation is grade 2, a fix sharing a file within an hour is grade 1.
- **D** — re-phrasings that share no words with their targets (synonyms only). Reported separately.
- **Session-start cases** — branch, plan, task, changed files and last prompt; scored by recall of the packed context, with diversify (MMR) on and off.

## Gate

A category fails when its mean nDCG@10 drops by more than `--max-drop`
(default 0.03) **and** the paired bootstrap's upper bound is below zero. The
gate also fails when a baseline query is missing from the run. The CLI exits 1 on failure.

### `--against <adapter>` (local search changes)

`--against` runs a second adapter on the same corpus and fails when **any**
category's mean nDCG@10 is more than 0.01 below it. Changes to the local search
path must pass `--adapter local-sidecar --against fts-identsplit` (no category
loses to keyword-only search) on the synthetic corpus and on a private one.

- `SENTINAL_EVAL_COVERAGE=<0..1>` makes `local-sidecar` embed only that
  fraction of observations, newest first — search while the re-embed runs.
- Known issue (Bun 1.3.10): a run that loads both `local-legacy`
  (`@xenova/transformers`) and `local-sidecar` (v3) in one process panics at
  exit after printing its verdict (exit 133). The printed `against …: PASS`
  line is the result.

## Privacy

Real memory databases contain private text. So:

- Baselines may only be written for corpora under `tests/eval/fixtures/` — `--update-baseline` refuses anything else.
- Results and baselines contain query ids, sets and numbers — never query or observation text.
- A run on any other corpus writes its results to `$SENTINAL_HOME/eval/` (or `--out`); `tests/eval/out/` is gitignored.
- `from-memory-db.ts` refuses an `--out` inside the repository.
- The committed corpus is generated from fictional topics; `corpus/corpus.test.ts` scans it for home paths, emails and token-like strings.
