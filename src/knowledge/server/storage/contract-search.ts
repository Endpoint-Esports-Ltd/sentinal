/**
 * Contract cases for candidate retrieval and the embed queue (split from
 * contract.ts for length). Called from `runStorageContract`.
 */
import { describe, expect, it } from "bun:test";
import {
  MAX_EMBED_ATTEMPTS,
  embedQueueScope,
  jobScope,
  type KnowledgeStorage,
  type ProjectScope,
} from "./types.js";
import { as, freshTenant, input, setupProject } from "./contract.js";

export const MODEL = { modelKey: "fake|fp32|384", dim: 384, dtype: "fp32" };

/** A normalized 384-dim vector pointing mostly along `axis`. */
export function axisVector(axis: number, tilt = 0): Float32Array {
  const v = new Float32Array(384);
  v[axis] = 1;
  if (tilt) v[(axis + 1) % 384] = tilt;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

async function created(
  s: KnowledgeStorage,
  ps: ProjectScope,
  over: Parameters<typeof input>[0],
): Promise<number> {
  const r = await s.createObservation(ps, input(over));
  if (r.status !== "created") throw new Error(`expected created: ${r.status}`);
  return r.observation.id;
}

/** Claim every job of `tenantId` (other tests' jobs are leased, harmlessly). */
async function claimFor(s: KnowledgeStorage, tenantId: string) {
  const jobs = await s.claimEmbedJobs(embedQueueScope(), 1000);
  return jobs.filter((j) => j.tenantId === tenantId);
}

export function runSearchContract(storage: () => KnowledgeStorage): void {
  const s = () => storage();

  describe("search candidates", () => {
    it("should find rows by full text before they have vectors", async () => {
      const ps = await setupProject(s(), freshTenant(), "alice");
      const id = await created(s(), ps, {
        title: "Sidecar socket retry",
        content: "readSidecarPort falls back to HTTP",
      });
      await created(s(), ps, { title: "Unrelated", content: "nothing here" });
      const c = await s().searchCandidates(ps, {
        queryVector: axisVector(1),
        terms: ["sidecar", "port"],
        modelId: MODEL.modelKey,
        limit: 50,
      });
      expect(c.fts.map((x) => x.id)).toEqual([id]);
      expect(c.vector).toEqual([]);
      expect(c.plan).toBe("exact");
      const ftsOnly = await s().searchCandidates(ps, {
        queryVector: null,
        terms: ["sidecar"],
        modelId: MODEL.modelKey,
        limit: 50,
      });
      expect(ftsOnly.plan).toBe("none");
    });

    it("should rank vectors by cosine after embedding, per model", async () => {
      const tenant = freshTenant();
      const ps = await setupProject(s(), tenant, "alice");
      const near = await created(s(), ps, { title: "near" });
      const far = await created(s(), ps, { title: "far" });
      for (const job of await claimFor(s(), tenant)) {
        const v = job.observationId === near ? axisVector(5) : axisVector(9);
        await s().storeVectors(jobScope(job), job.observationId, [v], MODEL);
      }
      const c = await s().searchCandidates(ps, {
        queryVector: axisVector(5, 0.1),
        terms: [],
        modelId: MODEL.modelKey,
        limit: 50,
      });
      expect(c.vector.map((x) => x.id)).toEqual([near, far]);
      expect(c.plan).toBe("exact");
      const other = await s().searchCandidates(ps, {
        queryVector: axisVector(5),
        terms: [],
        modelId: "other|q8|384",
        limit: 50,
      });
      expect(other.vector).toEqual([]);
      expect(await s().pendingEmbeddings(ps)).toBe(0);
    });

    it("should apply type, author and validity filters and flag entity matches", async () => {
      const ps = await setupProject(s(), freshTenant(), "alice");
      const keep = await created(s(), ps, {
        type: "decision",
        title: "kiwi plan",
        filePaths: ["src/a.ts"],
      });
      await created(s(), as(ps, "bob"), {
        type: "decision",
        title: "kiwi bob",
      });
      await created(s(), ps, { type: "fix", title: "kiwi fix" });
      const stale = await created(s(), ps, {
        type: "decision",
        title: "kiwi old",
      });
      await s().updateObservation(ps, stale, { invalidatedAt: 1 });
      const q = {
        queryVector: null,
        terms: ["kiwi"],
        modelId: MODEL.modelKey,
        limit: 50,
        types: ["decision"],
        author: "alice",
        boostKeys: ["file:src/a.ts"],
      };
      const c = await s().searchCandidates(ps, q);
      expect(c.fts.map((x) => x.id)).toEqual([keep]);
      expect(c.fts[0]!.entityMatch).toBe(true);
      const all = await s().searchCandidates(ps, {
        ...q,
        includeInvalid: true,
      });
      expect(all.fts.map((x) => x.id).sort()).toEqual([keep, stale].sort());
    });

    it("should return entity hits, recent and core lists", async () => {
      const ps = await setupProject(s(), freshTenant(), "alice");
      const t0 = Date.now() - 60_000;
      const a = await created(s(), ps, {
        filePaths: ["src/x/y.ts"],
        timestamp: t0,
      });
      const b = await created(s(), ps, {
        shared: true,
        filePaths: [],
        timestamp: t0 + 1000,
      });
      expect(
        (await s().entityHits(ps, ["file:src/x/y.ts"], 10)).map((x) => x.id),
      ).toEqual([a]);
      expect((await s().recent(ps, 10)).map((x) => x.id)).toEqual([b, a]);
      expect((await s().core(ps, 10)).map((x) => x.id)).toEqual([b]);
    });
  });

  describe("embed queue", () => {
    it("should claim private rows too, and lease them", async () => {
      const tenant = freshTenant();
      const ps = await setupProject(s(), tenant, "alice");
      const id = await created(s(), ps, {
        visibility: "private",
        title: "secret",
      });
      expect(await s().pendingEmbeddings(ps)).toBe(1);
      expect(await s().pendingEmbeddings(as(ps, "bob"))).toBe(0);
      const jobs = await claimFor(s(), tenant);
      expect(jobs.map((j) => j.observationId)).toEqual([id]);
      // The enqueue time (for queue-wait and embedding-lag metrics).
      expect(Math.abs(jobs[0]!.enqueuedAt - Date.now())).toBeLessThan(60_000);
      expect(jobs[0]!.text.startsWith("decision | secret |")).toBe(true);
      // Leased: a second claim does not return it.
      expect(await claimFor(s(), tenant)).toEqual([]);
    });

    it("should make released claims claimable at once, without spending an attempt", async () => {
      const tenant = freshTenant();
      const ps = await setupProject(s(), tenant, "alice");
      await created(s(), ps, {});
      for (let i = 0; i < MAX_EMBED_ATTEMPTS + 2; i++) {
        const jobs = await claimFor(s(), tenant);
        expect(jobs.length).toBe(1);
        await s().releaseEmbedJobs(embedQueueScope(), jobs);
      }
      // Never given up: releases are not failures.
      expect((await claimFor(s(), tenant)).length).toBe(1);
    });

    it("should retry a failed job and give up after the attempt cap", async () => {
      const tenant = freshTenant();
      const ps = await setupProject(s(), tenant, "alice");
      await created(s(), ps, {});
      for (let i = 0; i < MAX_EMBED_ATTEMPTS; i++) {
        const jobs = await claimFor(s(), tenant);
        expect(jobs.length).toBe(1);
        await s().failEmbedJob(jobScope(jobs[0]!), jobs[0]!.observationId, "x");
      }
      expect(await claimFor(s(), tenant)).toEqual([]);
      expect(await s().pendingEmbeddings(ps)).toBe(1);
    });

    it("should drop the job when its observation is deleted", async () => {
      const tenant = freshTenant();
      const ps = await setupProject(s(), tenant, "alice");
      const id = await created(s(), ps, {});
      await s().deleteObservation(ps, id);
      expect(await claimFor(s(), tenant)).toEqual([]);
    });
  });
}
