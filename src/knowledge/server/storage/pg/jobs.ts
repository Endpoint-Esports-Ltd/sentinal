/**
 * Embed queue SQL (Postgres). `embed_jobs` carries ids only and has no RLS,
 * so claiming spans tenants (`FOR UPDATE SKIP LOCKED`, lease by bumping
 * `run_after`). Reading the text and storing vectors run per job inside
 * `withEmbedScope`, which may read the job tenant's private rows — and
 * nothing of any other tenant.
 *
 * Every statement here runs inside `sql.begin` (a connection of its own),
 * never as a plain pooled query: a plain pooled query occasionally never
 * resolved under load on a `--role all` replica (Phase 4 Task 15, see
 * wal.ts).
 */
import type { SQL } from "bun";
import { composeEmbeddingText } from "../../../../retrieval/index.js";
import {
  EMBED_LEASE_MS,
  MAX_EMBED_ATTEMPTS,
  type EmbedJob,
  type JobScope,
  type VectorModel,
} from "../types.js";
import { num, pgArray, vectorLiteral, withEmbedScope } from "./tx.js";

export async function claimEmbedJobs(sql: SQL, n: number): Promise<EmbedJob[]> {
  const claimed = (await sql.begin((tx) =>
    tx.unsafe(
      `UPDATE embed_jobs j
        SET attempts = j.attempts + 1,
            run_after = now() + make_interval(secs => $2::float8 / 1000)
      WHERE j.observation_id IN (
        SELECT observation_id FROM embed_jobs
         WHERE run_after <= now() AND attempts < $3
         ORDER BY run_after LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING j.observation_id, j.tenant_id, j.project_id, j.enqueued_at`,
      [n, EMBED_LEASE_MS, MAX_EMBED_ATTEMPTS],
    ),
  )) as {
    observation_id: string;
    tenant_id: string;
    project_id: string;
    enqueued_at: Date;
  }[];
  const out: EmbedJob[] = [];
  for (const c of claimed) {
    const scope: JobScope = {
      kind: "embed-job",
      tenantId: c.tenant_id,
      projectId: c.project_id,
    };
    const id = num(c.observation_id);
    const text = await withEmbedScope(sql, scope, async (tx) => {
      const [o] =
        await tx`SELECT type, title, content, tags, file_paths FROM observations
          WHERE id = ${id} AND project_id = ${scope.projectId}`;
      return o
        ? composeEmbeddingText({
            type: o.type,
            title: o.title,
            content: o.content,
            tags: o.tags ?? [],
            filePaths: o.file_paths ?? [],
          })
        : null;
    });
    if (text !== null) {
      out.push({
        tenantId: c.tenant_id,
        projectId: c.project_id,
        observationId: id,
        text,
        enqueuedAt: c.enqueued_at.getTime(),
      });
    }
  }
  return out;
}

export async function storeVectors(
  sql: SQL,
  js: JobScope,
  observationId: number,
  vectors: readonly Float32Array[],
  model: VectorModel,
): Promise<void> {
  await withEmbedScope(sql, js, async (tx) => {
    const [o] = await tx`SELECT author, visibility FROM observations
        WHERE id = ${observationId} AND project_id = ${js.projectId}`;
    if (!o) return;
    await tx`DELETE FROM observation_vectors
      WHERE observation_id = ${observationId} AND model_id = ${model.modelKey}`;
    for (let chunk = 0; chunk < vectors.length; chunk++) {
      await tx`INSERT INTO observation_vectors
        (observation_id, model_id, chunk, tenant_id, project_id, author, visibility, dim, dtype, embedding)
        VALUES (${observationId}, ${model.modelKey}, ${chunk}, ${js.tenantId}, ${js.projectId},
                ${o.author}, ${o.visibility}, ${model.dim}, ${model.dtype},
                ${vectorLiteral(vectors[chunk]!)}::halfvec)`;
    }
    await tx`DELETE FROM embed_jobs WHERE observation_id = ${observationId} AND tenant_id = ${js.tenantId}`;
  });
}

export async function failEmbedJob(
  sql: SQL,
  js: JobScope,
  observationId: number,
  error: string,
): Promise<void> {
  await sql.begin(
    (
      tx,
    ) => tx`UPDATE embed_jobs SET run_after = now(), last_error = ${error.slice(0, 2000)}
    WHERE observation_id = ${observationId} AND tenant_id = ${js.tenantId}`,
  );
}

/** Undo the lease and the attempt of claimed jobs that were never processed. */
export async function releaseEmbedJobs(
  sql: SQL,
  jobs: readonly Pick<EmbedJob, "tenantId" | "observationId">[],
): Promise<void> {
  if (jobs.length === 0) return;
  const ids = jobs.map((j) => j.observationId);
  const tenants = jobs.map((j) => j.tenantId);
  await sql.begin((tx) =>
    tx.unsafe(
      `UPDATE embed_jobs j SET run_after = now(), attempts = GREATEST(0, j.attempts - 1)
         FROM unnest($1::bigint[], $2::text[]) AS r(id, tenant)
        WHERE j.observation_id = r.id AND j.tenant_id = r.tenant`,
      [pgArray(sql, ids, "BIGINT"), pgArray(sql, tenants, "TEXT")],
    ),
  );
}
