/**
 * Pure write preparation shared by every `KnowledgeStorage` implementation,
 * mirroring the sidecar's `addObservationDeduped` (src/memory/observation-
 * dedupe.ts): sanitize first, then sign (D10), with a client `signature`
 * honoured for `error` rows (D3). Adds the server's derived fields:
 * identifier text for FTS, entities, and the composed embedding text.
 */
import {
  computeDedupeSignature,
  isAutoCapture,
} from "../../../memory/dedupe-signature.js";
import { sanitizeObservationFields } from "../../../memory/sanitize.js";
import {
  composeEmbeddingText,
  entityKey,
  extractEntities,
  identifierTokens,
} from "../../../retrieval/index.js";
import type { Entity } from "../../../retrieval/index.js";
import type { CreateInput } from "./types.js";

export {
  AUTO_CAPTURE_DEDUP_WINDOW_MS,
  FIX_TITLE_DEDUP_WINDOW_MS,
} from "../../../memory/observation-dedupe.js";

export interface PreparedObservation extends CreateInput {
  dedupeSignature: string | null;
  /** Auto-captured `fix`: also dedupes on (project, title) within 5 min. */
  titleDedupe: boolean;
  identText: string;
  entities: Entity[];
  entityKeys: string[];
  embedText: string;
}

export function prepareObservation(input: CreateInput): PreparedObservation {
  const clean = sanitizeObservationFields({
    title: input.title,
    content: input.content,
  });
  const obs = { ...input, title: clean.title, content: clean.content };
  const clientSignature = obs.metadata?.signature;
  const dedupeSignature =
    obs.type === "error" &&
    typeof clientSignature === "string" &&
    clientSignature
      ? clientSignature
      : computeDedupeSignature(obs);
  const identText = identifierTokens(
    [obs.title, obs.content, ...obs.filePaths, ...obs.tags].join(" "),
  ).join(" ");
  const entities = extractEntities(obs);
  return {
    ...obs,
    dedupeSignature,
    titleDedupe: obs.type === "fix" && isAutoCapture(obs.metadata),
    identText,
    entities,
    entityKeys: entities.map(entityKey),
    embedText: composeEmbeddingText(obs),
  };
}
