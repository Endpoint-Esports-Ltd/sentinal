/**
 * Build a PRIVATE eval corpus from a real Sentinal memory.db (the 2026-12-18
 * spike's method), for measuring retrieval on real data.
 *
 *   bun tests/eval/corpus/from-memory-db.ts <memory.db> --out <file>
 *       [--a <id\tquery tsv>] [--d <id\tquery tsv>]
 *
 * B (`<identifier> <intent>`), C (first error line → error + nearby fixes)
 * and session-start cases are derived automatically; A and D need
 * hand-written queries, passed as TSVs. The output contains real
 * observation text, so it is REFUSED inside the repository — keep it under
 * $SENTINAL_HOME/eval/ and run `eval:retrieval --corpus <file>` against it.
 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { lcg } from "../bootstrap.js";
import type {
  EvalCorpus,
  EvalObservation,
  EvalQuery,
  SessionStartCase,
} from "../types.js";
import { INTENTS } from "./topics.js";

const HOUR = 3_600_000;
const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

function real(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    rest.unshift(basename(cur));
    cur = dirname(cur);
  }
  return resolve(realpathSync(cur), ...rest);
}

/** Throws when `out` lies inside `repoRoot` (private text must not land there). */
export function assertOutsideRepo(out: string, repoRoot = REPO_ROOT): void {
  const o = real(out);
  const r = real(repoRoot);
  if (o === r || o.startsWith(r + sep)) {
    throw new Error(
      `Refusing to write ${out}: it is inside the repository, and a corpus built from memory.db contains private text. Use $SENTINAL_HOME/eval/.`,
    );
  }
}

interface Row extends EvalObservation {
  session: string;
  project: string;
  auto: boolean;
}

const normTitle = (t: string) =>
  t.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

const strip = (s: string) =>
  s
    .replace(/(?:~|\.{0,2})?\/[\w.@~+-]+(?:\/[\w.@~+-]+)+/g, " ")
    .replace(/0x[0-9a-f]+|\b[0-9a-f]{7,}\b/gi, " ")
    .replace(/\d+(\.\d+)*/g, " ")
    .replace(/[`"'{}()[\]<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const ERR_LINE =
  /(error|failed|fail\b|cannot|can't|not found|no such|exception|refused|denied|invalid|unexpected|timed? ?out|missing|undefined)/i;

function readTsv(path: string): [string, string][] {
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [id, ...q] = l.split("\t");
      return [id!.trim(), q.join("\t").trim()];
    });
}

export function buildCorpusFromDb(
  dbPath: string,
  opts: { aTsv?: string; dTsv?: string; seed?: number } = {},
): EvalCorpus {
  const db = new Database(dbPath, { readonly: true });
  const raw = db
    .query(
      "SELECT id, session_id, project_path, timestamp, type, title, content, file_paths, tags, metadata FROM observations ORDER BY timestamp, id",
    )
    .all() as Record<string, string | number | null>[];
  db.close();

  const json = <T>(v: unknown, d: T): T => {
    try {
      return (JSON.parse(String(v ?? "")) as T) ?? d;
    } catch {
      return d;
    }
  };
  const rows: Row[] = raw.map((r) => ({
    id: Number(r.id),
    type: String(r.type),
    title: String(r.title),
    content: String(r.content),
    filePaths: json<string[]>(r.file_paths, []),
    tags: json<string[]>(r.tags, []),
    timestamp: Number(r.timestamp),
    session: String(r.session_id),
    project: String(r.project_path),
    auto: String(
      json<{ source?: string }>(r.metadata, {}).source ?? "",
    ).startsWith("auto"),
  }));

  const rand = lcg(opts.seed ?? 7);
  const shuffle = <T>(xs: T[]) =>
    xs
      .map((x) => [rand(), x] as const)
      .sort((a, b) => a[0] - b[0])
      .map((x) => x[1]);
  const queries: EvalQuery[] = [];

  // A / D: hand-written queries; near-duplicate titles are grade 1.
  const aRel = new Map<string, Record<string, number>>();
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const relFor = (id: string) => {
    const src = byId.get(id);
    if (!src) throw new Error(`TSV references unknown observation ${id}`);
    const rel: Record<string, number> = { [id]: 2 };
    for (const r of rows) {
      if (r.id !== src.id && normTitle(r.title) === normTitle(src.title)) {
        rel[String(r.id)] = 1;
      }
    }
    return rel;
  };
  if (opts.aTsv) {
    for (const [id, query] of readTsv(opts.aTsv)) {
      const rel = relFor(id);
      aRel.set(id, rel);
      queries.push({ qid: `A${id}`, set: "A", query, rel });
    }
  }

  // B: identifiers and distinctive file names from curated observations.
  const hay = rows.map((r) => ({
    id: String(r.id),
    s: `${r.filePaths.join(" ")}\n${r.content}\n${r.title}`,
  }));
  const cand: string[] = [];
  for (const r of shuffle(rows.filter((x) => !x.auto))) {
    const bases = r.filePaths
      .map((f) => f.split("/").pop()!)
      .filter(
        (b) =>
          /[a-z]/.test(b) &&
          b.length >= 8 &&
          !/^(SKILL|README|package|index|tsconfig)\./i.test(b) &&
          !/^\d{4}-\d\d-\d\d/.test(b),
      );
    const idents = (
      r.content.match(
        /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b|\b[a-z]+(?:_[a-z0-9]+)+\b/g,
      ) ?? []
    ).filter((s) => s.length >= 9);
    for (const s of [...bases, ...idents]) if (!cand.includes(s)) cand.push(s);
  }
  let nb = 0;
  for (const sym of cand) {
    if (nb >= 40) break;
    const hits = hay.filter((h) => h.s.includes(sym)).map((h) => h.id);
    if (hits.length < 2 || hits.length > 20) continue;
    queries.push({
      qid: `B${nb}`,
      set: "B",
      query: `${sym} ${INTENTS[nb % INTENTS.length]}`,
      rel: Object.fromEntries(hits.map((h) => [h, 1])),
    });
    nb++;
  }

  // C: first error line → the error (2), same-line errors and fixes within
  // an hour that share a file (1).
  const seen = new Set<string>();
  let nc = 0;
  for (const r of shuffle(rows.filter((x) => x.type === "error"))) {
    if (nc >= 40) break;
    const summary = r.content.match(/Summary: ([^\n]+)/)?.[1];
    const lines = [...(summary ? [summary] : []), ...r.content.split("\n")]
      .filter((l) => ERR_LINE.test(l))
      .map((l) => strip(l.replace(/^(Error:|Summary:|Tool:|Command:)\s*/, "")))
      .filter(
        (l) => l.length >= 25 && l.length <= 140 && l.split(" ").length >= 4,
      );
    const q = lines[0];
    if (!q || seen.has(q.toLowerCase())) continue;
    const key = q.toLowerCase();
    seen.add(key);
    const rel: Record<string, number> = { [String(r.id)]: 2 };
    for (const o of rows) {
      if (o.id === r.id) continue;
      if (o.type === "error" && strip(o.content).toLowerCase().includes(key)) {
        rel[String(o.id)] = 1;
      }
      if (
        o.type === "fix" &&
        o.timestamp >= r.timestamp &&
        o.timestamp - r.timestamp <= HOUR &&
        (r.filePaths.some((f) => o.filePaths.includes(f)) ||
          (o.project === r.project &&
            strip(o.content).toLowerCase().includes(key)))
      ) {
        rel[String(o.id)] = 1;
      }
    }
    if (Object.keys(rel).length > 21) continue;
    queries.push({ qid: `C${nc++}`, set: "C", query: q, rel });
  }

  if (opts.dTsv) {
    for (const [id, query] of readTsv(opts.dTsv)) {
      queries.push({
        qid: `D${id}`,
        set: "D",
        query,
        rel: aRel.get(id) ?? relFor(id),
      });
    }
  }

  // Session-start: a session's own files as context; relevant = earlier,
  // curated observations that share one of those files.
  const bySession = new Map<string, Row[]>();
  for (const r of rows) {
    const list = bySession.get(r.session) ?? [];
    list.push(r);
    bySession.set(r.session, list);
  }
  const sessions: SessionStartCase[] = [];
  for (const [sid, list] of bySession) {
    if (list.length < 2) continue;
    const now = list[0]!.timestamp;
    const changedFiles = [...new Set(list.flatMap((r) => r.filePaths))];
    const rel = rows.filter(
      (r) =>
        r.timestamp < now &&
        !r.auto &&
        r.filePaths.some((f) => changedFiles.includes(f)),
    );
    if (rel.length === 0 || rel.length > 30) continue;
    sessions.push({
      sid,
      now,
      context: { branch: "", changedFiles, lastPrompt: list[0]!.title },
      rel: Object.fromEntries(rel.map((r) => [String(r.id), 1])),
    });
  }

  return {
    name: `${basename(dbPath, ".db")}-private`,
    version: 1,
    observations: rows.map(({ session: _s, project: _p, auto: _a, ...o }) => o),
    queries,
    sessions,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dbPath = args[0];
  const out = flag("--out");
  if (!dbPath || !out) {
    console.error(
      "usage: from-memory-db.ts <memory.db> --out <file> [--a <tsv>] [--d <tsv>]",
    );
    process.exit(2);
  }
  assertOutsideRepo(out);
  const corpus = buildCorpusFromDb(dbPath, {
    aTsv: flag("--a"),
    dTsv: flag("--d"),
  });
  writeFileSync(out, JSON.stringify(corpus));
  const n = (s: string) => corpus.queries.filter((q) => q.set === s).length;
  console.log(
    `wrote ${out}: ${corpus.observations.length} observations, A ${n("A")}, B ${n("B")}, C ${n("C")}, D ${n("D")}, sessions ${corpus.sessions!.length}`,
  );
}
