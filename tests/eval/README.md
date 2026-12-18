# Retrieval eval harness

Measures how well a retrieval pipeline finds the right observations. Every
change to `src/retrieval` or to a search path (the local sidecar, the
knowledge server) must run it.

```bash
bun run eval:retrieval                          # hybrid-gte vs its baseline
bun run eval:retrieval --adapter fts-identsplit # keyword-only reference
bun run eval:retrieval --update-baseline        # after an intended change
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

## Privacy

Real memory databases contain private text. So:

- Baselines may only be written for corpora under `tests/eval/fixtures/` — `--update-baseline` refuses anything else.
- Results and baselines contain query ids, sets and numbers — never query or observation text.
- A run on any other corpus writes its results to `$SENTINAL_HOME/eval/` (or `--out`); `tests/eval/out/` is gitignored.
- `from-memory-db.ts` refuses an `--out` inside the repository.
- The committed corpus is generated from fictional topics; `corpus/corpus.test.ts` scans it for home paths, emails and token-like strings.
