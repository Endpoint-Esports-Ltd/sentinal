/**
 * Seeded generator for tests/eval/fixtures/synthetic-v1.json.
 *
 *   bun tests/eval/corpus/generate-synthetic.ts   # rewrite the fixture
 *
 * 30 fictional topics × 20 observations (anchors, near-duplicate
 * follow-ups, patterns, auto-captured error/recurrence/fix triples,
 * auto-captured noise sharing vocabulary across topics), spread over 180
 * days, plus query sets A–D and session-start cases. Relevance is known by
 * construction. corpus.test.ts asserts that regenerating equals the frozen
 * file, so changing anything here means regenerating it (and its
 * baselines).
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { lcg } from "../bootstrap.js";
import type {
  EvalCorpus,
  EvalObservation,
  EvalQuery,
  SessionStartCase,
} from "../types.js";
import { GENERIC_NOTES, INTENTS, TOPICS } from "./topics.js";

const DAY = 86_400_000;
const MIN = 60_000;
export const SYNTHETIC_BASE = Date.UTC(2026, 5, 1);
export const SYNTHETIC_NAME = "synthetic-v1";

type Draft = Omit<EvalObservation, "id"> & { key: string };

const basename = (p: string) => p.split("/").pop()!;

export function generateSyntheticCorpus(seed = 20261218): EvalCorpus {
  const rand = lcg(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo));
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const drafts: Draft[] = [];
  const add = (d: Draft) => drafts.push(d);

  TOPICS.forEach((t, ti) => {
    const k = (s: string) => `${ti}:${s}`;
    const [f0, f1, f2] = t.files;
    const [i0, i1, i2] = t.idents;
    const tags = [t.key, t.repo];
    const start = SYNTHETIC_BASE + int(0, 110) * DAY + int(0, 1440) * MIN;

    t.aspects.forEach((a, ai) => {
      const file = ai === 0 ? f0 : f1;
      const ident = ai === 0 ? i0 : i1;
      const ts = start + ai * int(1, 10) * DAY;
      const type = ai === 0 ? "decision" : "discovery";
      add({
        key: k(`anchor${ai}`),
        type,
        title: a.title,
        content: `${a.doc} See ${ident} in ${file}.`,
        filePaths: [file],
        tags,
        timestamp: ts,
        shared: ai === 0,
      });
      add({
        key: k(`dup${ai}`),
        type,
        title: a.title,
        content: `${a.doc} Confirmed again for ${ident}.`,
        filePaths: [file],
        tags,
        timestamp: ts + int(5, 40) * DAY,
      });
    });

    add({
      key: k("pattern"),
      type: "pattern",
      title: `${t.area[0]!.toUpperCase()}${t.area.slice(1)} conventions in ${basename(f2)}`,
      content: `Call ${i2} through ${i0} and keep ${i1} configurable. ${pick(GENERIC_NOTES)}`,
      filePaths: [f2, f0],
      tags,
      timestamp: start + int(2, 30) * DAY,
    });
    add({
      key: k("owner"),
      type: "decision",
      title: `Ownership of ${t.area}`,
      content: `The ${t.repo} team owns ${t.area}. ${pick(GENERIC_NOTES)}`,
      filePaths: [],
      tags,
      timestamp: start + int(0, 20) * DAY,
    });

    t.errors.forEach((e, ei) => {
      const file = t.files[ei]!;
      const ts = start + int(3, 50) * DAY + int(0, 1440) * MIN;
      const err = {
        type: "error",
        title: `Error: ${e.line.slice(0, 72)}`,
        content: `Command: bun test ${file}\nError: ${e.line}\n${pick(GENERIC_NOTES)}`,
        filePaths: [file],
        tags: [...tags, "auto-capture"],
      };
      add({ key: k(`err${ei}`), ...err, timestamp: ts });
      add({
        key: k(`err${ei}-again`),
        ...err,
        timestamp: ts + int(1, 6) * DAY,
      });
      add({
        key: k(`fix${ei}`),
        type: "fix",
        title: `Fixed ${basename(file)}: ${e.fix.split(" ").slice(0, 6).join(" ")}`,
        content: e.fix,
        filePaths: [file],
        tags: [...tags, "auto-capture"],
        timestamp: ts + int(10, 50) * MIN,
      });
    });

    for (let n = 0; n < 3; n++) {
      const file = pick(t.files);
      add({
        key: k(`noisefix${n}`),
        type: "fix",
        title: `Fixed issue in ${basename(file)}`,
        content: `Edited ${file} after a failing run. ${pick(GENERIC_NOTES)}`,
        filePaths: [file],
        tags: [...tags, "auto-capture"],
        timestamp: start + int(1, 60) * DAY + int(0, 1440) * MIN,
      });
    }
    for (let n = 0; n < 3; n++) {
      const ident = t.idents[n]!;
      const file = t.files[(n + 1) % 3]!;
      add({
        key: k(`usage${n}`),
        type: "discovery",
        title: `${ident} usage in ${basename(file)}`,
        content: `${ident} is called from ${file}. ${pick(GENERIC_NOTES)} ${pick(GENERIC_NOTES)}`,
        filePaths: [file],
        tags,
        timestamp: start + int(1, 60) * DAY,
      });
    }
    for (let n = 0; n < 2; n++) {
      add({
        key: k(`progress${n}`),
        type: "discovery",
        title: `Progress on ${t.area}`,
        content: `${pick(GENERIC_NOTES)} ${pick(GENERIC_NOTES)}`,
        filePaths: [],
        tags,
        timestamp: start + int(1, 60) * DAY,
      });
    }
  });

  drafts.sort((a, b) => a.timestamp - b.timestamp || (a.key < b.key ? -1 : 1));
  const idOf = new Map<string, number>();
  const observations: EvalObservation[] = drafts.map(({ key, ...d }, i) => {
    idOf.set(key, i + 1);
    const o: EvalObservation = { id: i + 1, ...d };
    if (!o.shared) delete o.shared;
    return o;
  });
  const id = (ti: number, key: string) => String(idOf.get(`${ti}:${key}`)!);
  const pad = (n: number) => String(n).padStart(2, "0");

  const queries: EvalQuery[] = [];
  TOPICS.forEach((t, ti) => {
    t.aspects.forEach((a, ai) => {
      queries.push({
        qid: `A${pad(ti)}${"ab"[ai]}`,
        set: "A",
        query: a.para,
        rel: { [id(ti, `anchor${ai}`)]: 2, [id(ti, `dup${ai}`)]: 1 },
      });
    });
  });
  let b = 0;
  TOPICS.forEach((t, ti) => {
    for (const ident of t.idents.slice(0, 2)) {
      const hits = observations.filter((o) =>
        `${o.title}\n${o.content}\n${o.filePaths.join(" ")}`.includes(ident),
      );
      if (hits.length < 2 || hits.length > 20) continue;
      queries.push({
        qid: `B${pad(ti)}${ident === t.idents[0] ? "a" : "b"}`,
        set: "B",
        query: `${ident} ${INTENTS[b++ % INTENTS.length]}`,
        rel: Object.fromEntries(hits.map((o) => [String(o.id), 1])),
      });
    }
  });
  TOPICS.forEach((t, ti) => {
    t.errors.forEach((e, ei) => {
      queries.push({
        qid: `C${pad(ti)}${"ab"[ei]}`,
        set: "C",
        query: e.line,
        rel: {
          [id(ti, `err${ei}`)]: 2,
          [id(ti, `err${ei}-again`)]: 1,
          [id(ti, `fix${ei}`)]: 1,
        },
      });
    });
  });
  TOPICS.forEach((t, ti) => {
    queries.push({
      qid: `D${pad(ti)}`,
      set: "D",
      query: t.d,
      rel: { [id(ti, "anchor0")]: 2, [id(ti, "dup0")]: 1 },
    });
  });

  const now = SYNTHETIC_BASE + 185 * DAY;
  const sessions: SessionStartCase[] = TOPICS.map((t, ti) => ({
    sid: `S${pad(ti)}`,
    now,
    context: {
      branch: `feat/${t.key}`,
      plan: `docs/plans/2026-11-30-${t.key}.md`,
      task: t.aspects[1].title,
      changedFiles: [t.files[0], t.files[1]],
      lastPrompt: `continue the ${t.area} work`,
    },
    rel: Object.fromEntries(
      ["anchor0", "anchor1", "pattern", "owner"].map((k) => [id(ti, k), 1]),
    ),
  }));

  return { name: SYNTHETIC_NAME, version: 1, observations, queries, sessions };
}

if (import.meta.main) {
  const out = join(import.meta.dir, "..", "fixtures", `${SYNTHETIC_NAME}.json`);
  writeFileSync(out, JSON.stringify(generateSyntheticCorpus(), null, 2) + "\n");
  console.log(`wrote ${out}`);
}
