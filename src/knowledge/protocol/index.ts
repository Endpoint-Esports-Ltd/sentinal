/**
 * Knowledge server `/v1` protocol — zod schemas and inferred types shared by
 * the server (Phases 2, 4) and the client (Phases 5, 6). Routes are
 * `/v1/projects/{projectId}/…`; the server resolves the namespace from the
 * project's assignment (D9).
 *
 * Phases add NEW files only (`server-*` / `client-*`) and never edit this
 * barrel; the coordinator wires them in at merge.
 */
export * from "./ids.js";
export * from "./observations.js";
export * from "./search.js";
export * from "./meta.js";
export * from "./server-admin.js";
export * from "./server-errors.js";
export * from "./server-notifications.js";
export * from "./server-specs.js";
export * from "./server-team.js";
export * from "./client-config.js";
export * from "./namespaces.js";
