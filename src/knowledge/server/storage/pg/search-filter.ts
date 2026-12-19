/**
 * The candidate filters shared by the search statement and the pruning df
 * count ($1 project, $2 types, $3 author, $4 include invalid). One text, so
 * the two can never disagree on which rows exist (pruning's exactness rests
 * on it). Every branch applies them to `observations o` itself. There is
 * deliberately no shared `base` CTE: referenced by several branches it was
 * materialized — every visible row of the project, content and tsvectors
 * included, on every query (Phase 4 Task 15 load: 2 s at 100k rows).
 */
import { VALID_O, VIS_O } from "./reads.js";

export const FILTER_O = `o.project_id = $1 AND ${VIS_O}
         AND ($2::text[] IS NULL OR o.type = ANY($2::text[]))
         AND ($3::text IS NULL OR o.author = $3::text)
         AND ($4::boolean OR ${VALID_O})`;
