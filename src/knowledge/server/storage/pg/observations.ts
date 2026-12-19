/**
 * Observation writes and reads (Postgres). Every query also filters tenant
 * (via RLS), project and D11 visibility explicitly — storage enforces
 * isolation itself, and RLS enforces it again.
 */
import type { SQL } from "bun";
import type { Observation, ObservationPatch } from "../../../protocol/index.js";
import {
  AUTO_CAPTURE_DEDUP_WINDOW_MS,
  FIX_TITLE_DEDUP_WINDOW_MS,
  prepareObservation,
  type PreparedObservation,
} from "../write-prep.js";
import type {
  CreateInput,
  CreateResult,
  MutationResult,
  ProjectScope,
} from "../types.js";
import { bumpProject, upsertProject } from "./projects.js";
import { autoPromoteUsed } from "./team.js";
import { OBS_COLS, toObservation, type ObsRow } from "./rows.js";
import { date, num, pgArray, withScope, type Tx } from "./tx.js";

const VIS =
  "(visibility = 'team' OR author = current_setting('sentinal.subject', true))";

async function selectObservations(
  tx: Tx,
  ps: ProjectScope,
  ids: readonly number[],
  sql: SQL,
): Promise<Observation[]> {
  const rows = (await tx.unsafe(
    `SELECT ${OBS_COLS} FROM observations
      WHERE id = ANY($1::bigint[]) AND project_id = $2 AND ${VIS}`,
    [pgArray(sql, ids, "BIGINT"), ps.projectId],
  )) as ObsRow[];
  const byId = new Map(rows.map((r) => [num(r.id), toObservation(r)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

async function writeEntities(
  tx: Tx,
  sql: SQL,
  ps: ProjectScope,
  id: number,
  author: string,
  p: PreparedObservation,
): Promise<void> {
  await tx`DELETE FROM observation_entities WHERE observation_id = ${id}`;
  if (p.entities.length === 0) return;
  await tx`INSERT INTO observation_entities (observation_id, tenant_id, project_id, author, visibility, kind, key)
    SELECT ${id}, ${ps.tenantId}, ${ps.projectId}, ${author}, ${p.visibility}, k.kind, k.key
      FROM unnest(${pgArray(
        sql,
        p.entities.map((e) => e.kind),
        "TEXT",
      )}::text[],
                  ${pgArray(sql, p.entityKeys, "TEXT")}::text[]) AS k(kind, key)
    ON CONFLICT DO NOTHING`;
}

async function queueEmbed(
  tx: Tx,
  ps: ProjectScope,
  id: number,
  modelId: string,
): Promise<void> {
  await tx`INSERT INTO embed_jobs (observation_id, tenant_id, project_id, model_id)
    VALUES (${id}, ${ps.tenantId}, ${ps.projectId}, ${modelId})
    ON CONFLICT (observation_id) DO UPDATE
      SET attempts = 0, run_after = now(), last_error = NULL, enqueued_at = now()`;
}

/**
 * D11 dedupe target: team rows merge with team rows (any author); a private
 * row only into the same author's private row. `$5` is the visibility.
 */
const SAME_VIS = `visibility = $5 AND (visibility = 'team' OR author = current_setting('sentinal.subject', true))`;

async function findDuplicate(
  tx: Tx,
  ps: ProjectScope,
  p: PreparedObservation,
): Promise<number | null> {
  if (p.dedupeSignature) {
    const [r] = await tx.unsafe(
      `SELECT id FROM observations
        WHERE project_id = $1 AND type = $2 AND dedupe_signature = $3
          AND created_at >= $4 AND ${SAME_VIS}
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [
        ps.projectId,
        p.type,
        p.dedupeSignature,
        new Date(p.timestamp - AUTO_CAPTURE_DEDUP_WINDOW_MS),
        p.visibility,
      ],
    );
    if (r) return num(r.id);
  }
  if (p.titleDedupe) {
    const [r] = await tx.unsafe(
      `SELECT id FROM observations
        WHERE project_id = $1 AND type = 'fix' AND title = $2
          AND metadata->>'source' = $3 AND created_at >= $4 AND ${SAME_VIS}
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [
        ps.projectId,
        p.title,
        String(p.metadata.source),
        new Date(p.timestamp - FIX_TITLE_DEDUP_WINDOW_MS),
        p.visibility,
      ],
    );
    if (r) return num(r.id);
  }
  return null;
}

export async function createObservation(
  sql: SQL,
  ps: ProjectScope,
  input: CreateInput,
  modelId: string,
): Promise<CreateResult> {
  return withScope(sql, ps, async (tx) => {
    await upsertProject(tx, ps.tenantId, ps.projectId, input.displayName);
    const replay = async (): Promise<CreateResult> => {
      const [hit] =
        await tx`SELECT id, author FROM observations WHERE uid = ${input.uid}::uuid`;
      if (!hit || hit.author !== ps.subject || !hit) {
        return { status: "uid_conflict" };
      }
      const [obs] = await selectObservations(tx, ps, [num(hit.id)], sql);
      return obs
        ? { status: "replayed", observation: obs }
        : { status: "uid_conflict" };
    };
    const [seen] =
      await tx`SELECT id FROM observations WHERE uid = ${input.uid}::uuid`;
    if (seen) return replay();

    const p = prepareObservation(input);
    const dup = await findDuplicate(tx, ps, p);
    if (dup !== null) {
      await tx`UPDATE observations SET occurrences = occurrences + 1, last_seen = ${new Date(p.timestamp)},
          authors = CASE WHEN author = ${ps.subject} OR ${ps.subject} = ANY(authors)
                         THEN authors ELSE array_append(authors, ${ps.subject}::text) END
        WHERE id = ${dup}`;
      await bumpProject(tx, ps.projectId, 0);
      const [obs] = await selectObservations(tx, ps, [dup], sql);
      return { status: "deduped", observation: obs! };
    }

    const inserted = await tx`INSERT INTO observations
      (tenant_id, project_id, uid, session_id, type, title, content, file_paths, tags, metadata,
       quality_score, author, visibility, shared, dedupe_signature, created_at, valid_from, citations, ident_text)
      VALUES (${ps.tenantId}, ${ps.projectId}, ${p.uid}::uuid, ${p.sessionId}, ${p.type}, ${p.title}, ${p.content},
       ${pgArray(sql, p.filePaths, "TEXT")}::text[], ${pgArray(sql, p.tags, "TEXT")}::text[], ${p.metadata}::jsonb,
       ${p.qualityScore ?? 1}, ${ps.subject}, ${p.visibility}, ${p.shared ?? false}, ${p.dedupeSignature},
       ${new Date(p.timestamp)}, ${new Date(p.timestamp)}, ${p.citations ?? []}::jsonb, ${p.identText})
      ON CONFLICT (tenant_id, uid) DO NOTHING RETURNING id`;
    // A hidden row (another author's private) or a concurrent replay holds the uid.
    if (inserted.length === 0) return replay();
    const id = num(inserted[0].id);
    await writeEntities(tx, sql, ps, id, ps.subject, p);
    await queueEmbed(tx, ps, id, modelId);
    await bumpProject(tx, ps.projectId, 1);
    const [obs] = await selectObservations(tx, ps, [id], sql);
    return { status: "created", observation: obs! };
  });
}

export async function getObservations(
  sql: SQL,
  ps: ProjectScope,
  ids: readonly number[],
): Promise<Observation[]> {
  if (ids.length === 0) return [];
  return withScope(sql, ps, (tx) => selectObservations(tx, ps, ids, sql));
}

/** Usage of search hits: count, last-used time, then D11 auto-promotion. */
export async function markUsed(
  sql: SQL,
  ps: ProjectScope,
  ids: readonly number[],
): Promise<number> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return 0;
  return withScope(sql, ps, async (tx) => {
    const marked = (await tx.unsafe(
      `UPDATE observations SET use_count = use_count + 1, last_used_at = now()
        WHERE id = ANY($1::bigint[]) AND project_id = $2 AND ${VIS}
        RETURNING id`,
      [pgArray(sql, unique, "BIGINT"), ps.projectId],
    )) as unknown[];
    await autoPromoteUsed(tx, sql, ps, unique);
    return marked.length;
  });
}

export async function updateObservation(
  sql: SQL,
  ps: ProjectScope,
  id: number,
  patch: ObservationPatch,
  modelId: string,
): Promise<MutationResult> {
  return withScope(sql, ps, async (tx) => {
    const [cur] = await selectObservations(tx, ps, [id], sql);
    if (!cur) return "not_found";
    if (patch.visibility && cur.author !== ps.subject) return "forbidden";
    const old = prepareObservation({ ...cur, metadata: cur.metadata });
    const p = prepareObservation({
      ...cur,
      title: patch.title ?? cur.title,
      content: patch.content ?? cur.content,
      filePaths: patch.filePaths ?? cur.filePaths,
      tags: patch.tags ?? cur.tags,
      metadata: patch.metadata ?? cur.metadata,
      visibility: patch.visibility ?? cur.visibility,
    });
    await tx`UPDATE observations SET title = ${p.title}, content = ${p.content},
        file_paths = ${pgArray(sql, p.filePaths, "TEXT")}::text[], tags = ${pgArray(sql, p.tags, "TEXT")}::text[],
        metadata = ${p.metadata}::jsonb, visibility = ${p.visibility}, ident_text = ${p.identText},
        citations = ${patch.citations ?? cur.citations}::jsonb,
        invalidated_at = ${patch.invalidatedAt !== undefined ? date(patch.invalidatedAt) : date(cur.invalidatedAt)},
        superseded_by = ${patch.supersededBy !== undefined ? patch.supersededBy : cur.supersededBy}
      WHERE id = ${id}`;
    if (p.visibility !== cur.visibility) {
      await tx`UPDATE observation_vectors SET visibility = ${p.visibility} WHERE observation_id = ${id}`;
    }
    await writeEntities(tx, sql, ps, id, cur.author, p);
    if (p.embedText !== old.embedText) {
      await tx`DELETE FROM observation_vectors WHERE observation_id = ${id}`;
      await queueEmbed(tx, ps, id, modelId);
    }
    await bumpProject(tx, ps.projectId, 0);
    return "ok";
  });
}

export async function deleteObservation(
  sql: SQL,
  ps: ProjectScope,
  id: number,
): Promise<MutationResult> {
  return withScope(sql, ps, async (tx) => {
    const gone = await tx.unsafe(
      `DELETE FROM observations WHERE id = $1 AND project_id = $2 AND ${VIS} RETURNING id`,
      [id, ps.projectId],
    );
    if (gone.length === 0) return "not_found";
    await bumpProject(tx, ps.projectId, -1);
    return "ok";
  });
}
