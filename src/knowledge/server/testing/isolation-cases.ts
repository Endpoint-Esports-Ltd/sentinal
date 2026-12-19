/**
 * Shared cases for the isolation suites (isolation.test.ts on the in-memory
 * storage, isolation.pg.test.ts on Postgres with RLS): the project routes
 * with the scope each needs, the outsider callers, and the world they run in.
 */
import { expect } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import type { ServerStorage } from "../storage/server-types.js";
import { PID_A, PID_B, PID_C, body, makeApp, obs } from "./app-fixture.js";

/** Never assigned anywhere: the "does not exist" baseline. */
export const PID_X = "pid1_" + "9".repeat(64);
export const SECRET = "secret-ns";

export type Fixture = Awaited<ReturnType<typeof makeApp>>;

/**
 * t1: PID_A in `default` (alice's team row + alice's private row);
 * PID_B in `secret-ns` (one team row); PID_C an alias of PID_B.
 */
export async function buildWorld(
  f: Fixture,
  s: ServerStorage,
  opts: { drain?: boolean } = {},
) {
  const created = await body(
    await f.call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ title: "alpha team note" }),
    }),
  );
  const priv = await body(
    await f.call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ title: "alpha private note", visibility: "private" }),
    }),
  );
  const scope = { tenantId: "t1", subject: "fixture" };
  await s.createNamespace(scope, SECRET);
  await s.assign(scope, PID_B, SECRET);
  const r = await s.createObservation(
    { ...scope, projectId: PID_B, namespace: SECRET },
    {
      uid: newUuidV7(),
      sessionId: "s",
      type: "decision",
      title: "secret plan",
      content: "the hidden content",
      filePaths: [],
      tags: [],
      metadata: {},
      timestamp: Date.now(),
      visibility: "team",
    },
  );
  if (r.status !== "created") throw new Error(r.status);
  expect(await s.addAlias(scope, PID_C, PID_B)).toBe("created");
  if (opts.drain) await f.drain();
  return {
    ...f,
    teamId: created.id as number,
    privateId: priv.id as number,
    secretId: r.observation.id,
  };
}

export interface RouteCase {
  name: string;
  /** read | write | admin — the scope a caller needs inside the project. */
  needs: "read" | "write" | "admin";
  req: (
    pid: string,
    id: number,
  ) => { method: string; path: string; body?: unknown };
  /** Creating auto-assigns an unknown project, so it is not a 404 baseline. */
  assigns?: boolean;
}

const spec = {
  title: "Plan",
  status: "IN_PROGRESS",
  startedAt: 1000,
  tasks: [{ position: 0, title: "T1", status: "pending" }],
};

export const ROUTES: RouteCase[] = [
  {
    name: "create observation",
    needs: "write",
    assigns: true,
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/observations`,
      body: obs(),
    }),
  },
  {
    name: "get observations",
    needs: "read",
    req: (p, id) => ({
      method: "GET",
      path: `/v1/projects/${p}/observations?ids=${id}`,
    }),
  },
  {
    name: "mark observations used",
    needs: "read",
    req: (p, id) => ({
      method: "POST",
      path: `/v1/projects/${p}/usage`,
      body: { ids: [id] },
    }),
  },
  {
    name: "patch observation",
    needs: "write",
    req: (p, id) => ({
      method: "PATCH",
      path: `/v1/projects/${p}/observations/${id}`,
      body: { title: "x" },
    }),
  },
  {
    name: "delete observation",
    needs: "write",
    req: (p, id) => ({
      method: "DELETE",
      path: `/v1/projects/${p}/observations/${id}`,
    }),
  },
  {
    name: "timeline",
    needs: "read",
    req: (p) => ({ method: "GET", path: `/v1/projects/${p}/timeline` }),
  },
  {
    name: "stats",
    needs: "read",
    req: (p) => ({ method: "GET", path: `/v1/projects/${p}/stats` }),
  },
  {
    name: "search",
    needs: "read",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/search`,
      body: { query: "secret plan" },
    }),
  },
  {
    name: "context",
    needs: "read",
    req: (p) => ({
      method: "GET",
      path: `/v1/projects/${p}/context?query=secret`,
    }),
  },
  {
    name: "session-context",
    needs: "read",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/session-context`,
      body: { branch: "main", changedFiles: [] },
    }),
  },
  {
    name: "share",
    needs: "write",
    req: (p, id) => ({
      method: "POST",
      path: `/v1/projects/${p}/observations/${id}/share`,
      body: { shared: true },
    }),
  },
  {
    name: "promote",
    needs: "write",
    req: (p, id) => ({
      method: "POST",
      path: `/v1/projects/${p}/observations/${id}/promote`,
      body: {},
    }),
  },
  {
    name: "list specs",
    needs: "read",
    req: (p) => ({ method: "GET", path: `/v1/projects/${p}/specs` }),
  },
  {
    name: "get spec",
    needs: "read",
    req: (p) => ({ method: "GET", path: `/v1/projects/${p}/specs/plan` }),
  },
  {
    name: "put spec",
    needs: "write",
    req: (p) => ({
      method: "PUT",
      path: `/v1/projects/${p}/specs/plan`,
      body: spec,
    }),
  },
  {
    name: "append spec events",
    needs: "write",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/specs/plan/events`,
      body: { events: [{ uid: newUuidV7(), type: "task.done", at: 1 }] },
    }),
  },
  {
    name: "spec events",
    needs: "read",
    req: (p) => ({
      method: "GET",
      path: `/v1/projects/${p}/specs/plan/events`,
    }),
  },
  {
    name: "spec metrics",
    needs: "read",
    req: (p) => ({
      method: "GET",
      path: `/v1/projects/${p}/specs/plan/metrics`,
    }),
  },
  {
    name: "create notification",
    needs: "write",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/notifications`,
      body: { uid: newUuidV7(), type: "warning", title: "hi" },
    }),
  },
  {
    name: "list notifications",
    needs: "read",
    req: (p) => ({ method: "GET", path: `/v1/projects/${p}/notifications` }),
  },
  {
    name: "maintain",
    needs: "admin",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/admin/maintain`,
      body: { action: "stats" },
    }),
  },
  {
    name: "purge private",
    needs: "admin",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/admin/purge-private`,
      body: {},
    }),
  },
  {
    name: "canary",
    needs: "admin",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/admin/canary`,
      body: {},
    }),
  },
  {
    name: "move",
    needs: "admin",
    req: (p) => ({
      method: "POST",
      path: `/v1/projects/${p}/move`,
      body: { namespace: "default" },
    }),
  },
];

/** Callers outside a project, and which project they try. */
export const OUTSIDERS: { who: string; pid: string; why: string }[] = [
  { who: "other-tenant", pid: PID_A, why: "wrong tenant" },
  { who: "grants", pid: PID_B, why: "wrong namespace" },
  { who: "grants", pid: PID_C, why: "alias to a forbidden project" },
  { who: "narrow", pid: PID_B, why: "project-narrowed token" },
  { who: "hcd-admin", pid: PID_A, why: "admin of another namespace" },
];

export async function send(
  f: Fixture,
  as: string,
  r: ReturnType<RouteCase["req"]>,
) {
  const res = await f.call(r.method, r.path, { as, body: r.body });
  return {
    status: res.status,
    text: await res.text(),
    type: res.headers.get("content-type"),
  };
}
