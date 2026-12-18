import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STOP_WORDS } from "../../../src/retrieval/identifiers.js";
import type { Baseline, EvalCorpus } from "../types.js";
import { generateSyntheticCorpus } from "./generate-synthetic.js";
import { assertOutsideRepo, buildCorpusFromDb } from "./from-memory-db.js";
import { TOPICS } from "./topics.js";

const FIXTURE = resolve(import.meta.dir, "..", "fixtures", "synthetic-v1.json");
const REPO = resolve(import.meta.dir, "..", "..", "..");

const words = (s: string) =>
  (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (w) => w.length >= 3 && !STOP_WORDS.has(w),
  );

describe("synthetic corpus", () => {
  const corpus = generateSyntheticCorpus();

  it("regenerating equals the frozen fixture", () => {
    const frozen = JSON.parse(readFileSync(FIXTURE, "utf-8")) as EvalCorpus;
    expect(corpus).toEqual(frozen);
  });

  it("has the planned shape", () => {
    expect(TOPICS.length).toBeGreaterThanOrEqual(30);
    expect(corpus.observations.length).toBeGreaterThanOrEqual(550);
    const count = (s: string) =>
      corpus.queries.filter((q) => q.set === s).length;
    expect(count("A")).toBeGreaterThanOrEqual(50);
    expect(count("B")).toBeGreaterThanOrEqual(30);
    expect(count("C")).toBeGreaterThanOrEqual(30);
    expect(count("D")).toBeGreaterThanOrEqual(25);
    expect(corpus.sessions!.length).toBeGreaterThanOrEqual(25);
    const ids = new Set(corpus.observations.map((o) => String(o.id)));
    for (const q of [...corpus.queries, ...corpus.sessions!]) {
      for (const id of Object.keys(q.rel)) expect(ids.has(id)).toBe(true);
    }
    const qids = corpus.queries.map((q) => q.qid);
    expect(new Set(qids).size).toBe(qids.length);
  });

  it("D queries share no content word with their relevant observations", () => {
    const byId = new Map(corpus.observations.map((o) => [String(o.id), o]));
    for (const q of corpus.queries.filter((x) => x.set === "D")) {
      const docWords = new Set(
        Object.keys(q.rel).flatMap((id) => {
          const o = byId.get(id)!;
          return words(`${o.title} ${o.content} ${o.filePaths.join(" ")}`);
        }),
      );
      const shared = words(q.query).filter((w) => docWords.has(w));
      expect({ qid: q.qid, shared }).toEqual({ qid: q.qid, shared: [] });
    }
  });

  it("contains nothing that looks private", () => {
    const text = readFileSync(FIXTURE, "utf-8");
    for (const re of [
      /\/Users\//,
      /\/home\//,
      /C:\\\\Users/i,
      /[\w.+-]+@[\w-]+\.[\w.]+/,
      /dcap_/,
      /\b(?:sk|ghp|gho|xox[bp])[-_][A-Za-z0-9]{10,}/,
      /\b[A-Za-z0-9+/]{40,}={0,2}/,
      /endpoint.?esports|sentinal/i,
    ]) {
      expect({ re: re.source, hit: re.test(text) }).toEqual({
        re: re.source,
        hit: false,
      });
    }
  });
});

describe("from-memory-db", () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it("refuses an --out inside the repository", () => {
    expect(() =>
      assertOutsideRepo(join(REPO, "tests", "eval", "x.json"), REPO),
    ).toThrow(/inside the repository/);
    expect(() =>
      assertOutsideRepo(join(tmpdir(), "x.json"), REPO),
    ).not.toThrow();
  });

  it("builds B, C and session cases from a memory.db, plus A/D from TSVs", () => {
    tmp = mkdtempSync(join(tmpdir(), "eval-db-"));
    const dir = tmp;
    const db = new Database(join(dir, "memory.db"));
    db.run(`CREATE TABLE observations (id INTEGER PRIMARY KEY, session_id TEXT,
      project_path TEXT, timestamp INTEGER, type TEXT, title TEXT, content TEXT,
      file_paths TEXT, tags TEXT, metadata TEXT)`);
    const ins = db.prepare(
      "INSERT INTO observations VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    const H = 3_600_000;
    const rows: [number, string, number, string, string, string, string[]][] = [
      [
        1,
        "s1",
        0,
        "decision",
        "Use reconcileLedgerBatch",
        "reconcileLedgerBatch runs nightly",
        ["svc/ledger.ts"],
      ],
      [
        2,
        "s1",
        H,
        "discovery",
        "Batch size",
        "reconcileLedgerBatch is slow on big tenants",
        ["svc/ledger.ts"],
      ],
      [
        3,
        "s2",
        2 * H,
        "error",
        "Error",
        "Error: ledger cursor is ahead of the head commit",
        ["svc/ledger.ts"],
      ],
      [
        4,
        "s2",
        2 * H + 600_000,
        "fix",
        "Fixed cursor",
        "Reset the cursor",
        ["svc/ledger.ts"],
      ],
      [
        5,
        "s3",
        30 * H,
        "pattern",
        "Ledger pattern",
        "Call reconcileLedgerBatch from the worker",
        ["svc/worker.ts"],
      ],
      [
        6,
        "s3",
        31 * H,
        "fix",
        "Fixed worker",
        "worker edits",
        ["svc/ledger.ts"],
      ],
    ];
    for (const [id, s, ts, type, title, content, files] of rows) {
      ins.run(
        id,
        s,
        "/p",
        ts,
        type,
        title,
        content,
        JSON.stringify(files),
        "[]",
        JSON.stringify({
          source: type === "fix" ? "auto-capture" : "mcp-tool",
        }),
      );
    }
    db.close();
    writeFileSync(join(dir, "a.tsv"), "1\tnightly books reconciliation\n");
    writeFileSync(join(dir, "d.tsv"), "1\tovernight accounts tally\n");

    const c = buildCorpusFromDb(join(dir, "memory.db"), {
      aTsv: join(dir, "a.tsv"),
      dTsv: join(dir, "d.tsv"),
    });
    expect(c.observations).toHaveLength(6);
    const b = c.queries.find(
      (q) => q.set === "B" && q.query.startsWith("reconcileLedgerBatch"),
    );
    expect(Object.keys(b!.rel).sort()).toEqual(["1", "2", "5"]);
    const cq = c.queries.find((q) => q.set === "C")!;
    expect(cq.query).toBe("ledger cursor is ahead of the head commit");
    expect(cq.rel).toEqual({ "3": 2, "4": 1 });
    expect(c.queries.find((q) => q.set === "A")!.rel).toEqual({ "1": 2 });
    expect(c.queries.find((q) => q.set === "D")!.query).toBe(
      "overnight accounts tally",
    );
    const s3 = c.sessions!.find((s) => s.sid === "s3")!;
    expect(s3.context.changedFiles).toEqual(["svc/worker.ts", "svc/ledger.ts"]);
    // earlier, non-auto observations sharing a changed file
    expect(Object.keys(s3.rel).sort()).toEqual(["1", "2", "3"]);
  });
});

describe("committed baselines (privacy guard)", () => {
  // A baseline built from a private corpus (a real memory.db) would leak its
  // query ids and per-query numbers. Every committed baseline must belong to
  // a fixture corpus, and every qid in it must exist in that fixture.
  const evalDir = join(import.meta.dir, "..");
  const baselineDir = join(evalDir, "baselines");
  const fixtures = new Map(
    readdirSync(join(evalDir, "fixtures"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const c = JSON.parse(
          readFileSync(join(evalDir, "fixtures", f), "utf-8"),
        ) as EvalCorpus;
        return [c.name, new Set(c.queries.map((q) => q.qid))] as const;
      }),
  );

  for (const file of readdirSync(baselineDir).filter((f) =>
    f.endsWith(".json"),
  )) {
    it(`${file} belongs to a fixture corpus`, () => {
      const b = JSON.parse(
        readFileSync(join(baselineDir, file), "utf-8"),
      ) as Baseline;
      const qids = fixtures.get(b.corpus);
      expect(qids).toBeDefined();
      expect(file.startsWith(`${b.corpus}.`)).toBe(true);
      for (const q of b.perQuery) expect(qids!.has(q.qid)).toBe(true);
    });
  }
});
