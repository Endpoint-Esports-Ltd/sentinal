import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { PID_A, PID_B } from "../server/testing/app-fixture.js";
import { newUuidV7 } from "../protocol/index.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp } from "./http.js";
import { AssociationCache } from "./associations.js";
import type { ClientConfig, ServerConfig } from "./config.js";
import { createResolver, type ResolverDeps } from "./resolve.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function pid(id: string, over: Partial<PortableProjectId> = {}) {
  return {
    id,
    source: "origin",
    displayName: "github.com/org/repo",
    portable: true,
    forkAmbiguous: false,
    idFile: "absent",
    warnings: [],
    ...over,
  } as PortableProjectId;
}

const srv = (name: string, over: Partial<ServerConfig> = {}): ServerConfig => ({
  name,
  url: `http://${name}.test`,
  discover: true,
  ...over,
});

interface Setup {
  servers: ServerConfig[];
  ids?: Record<string, PortableProjectId>;
  files?: Record<string, string>;
  assignedOn?: Record<string, string[]>;
  launchProject?: string | null;
  env?: Record<string, string>;
}

async function setup(o: Setup) {
  tmp = realpathSync(makeTmpDir());
  const notes: Array<{ source: string; projectPath: string }> = [];
  const https = new Map<string, KnowledgeHttp>();
  const servers = new Map<string, Awaited<ReturnType<typeof fakeServer>>>();
  for (const s of o.servers) {
    const f = await fakeServer();
    for (const p of o.assignedOn?.[s.name] ?? []) {
      // A first write assigns the project to the fixture's default namespace.
      await f.call("POST", `/v1/projects/${p}/observations`, {
        as: "alice",
        body: {
          uid: newUuidV7(),
          sessionId: "s",
          type: "decision",
          title: "t",
          content: "c",
          timestamp: 1,
          visibility: "team",
        },
      });
    }
    servers.set(s.name, f);
    https.set(
      s.name,
      new KnowledgeHttp(s, () => "alice", {
        fetch: f.fetch,
        sleep: async () => {},
      }),
    );
  }
  const envSeen: Array<Record<string, string | undefined>> = [];
  const config: ClientConfig = {
    servers: o.servers,
    associationTtlMs: 60_000,
    mode: "auto",
    errors: [],
  };
  const deps: ResolverDeps = {
    config,
    http: (s) => https.get(s.name)!,
    portableId: (key, env) => {
      envSeen.push(env);
      if (env.SENTINAL_PROJECT_ID) return pid(env.SENTINAL_PROJECT_ID);
      return o.ids?.[key] ?? pid(PID_A);
    },
    env: o.env ?? {},
    launchProject: o.launchProject ?? null,
    readFile: (p) => o.files?.[p] ?? null,
    associations: new AssociationCache({
      path: join(tmp, "assoc.json"),
      ttlMs: 60_000,
      now: Date.now,
    }),
    notify: (n) => notes.push(n),
  };
  return { resolver: createResolver(deps), notes, servers, envSeen, deps };
}

describe("resolveProject", () => {
  it("should return null when no server is configured", async () => {
    const { resolver } = await setup({ servers: [] });
    expect(await resolver.resolveProject("/repo")).toBeNull();
  });

  it("should associate the only server whose locate knows the project", async () => {
    const { resolver, deps } = await setup({
      servers: [srv("a"), srv("b")],
      assignedOn: { b: [PID_A] },
    });
    const r = await resolver.resolveProject("/repo");
    expect(r).toMatchObject({
      kind: "routed",
      server: { name: "b" },
      namespace: "default",
      projectId: PID_A,
    });
    expect(deps.associations.get(PID_A)?.server).toBe("b");
  });

  it("should use a cached association without any network call", async () => {
    const { resolver, deps, servers } = await setup({
      servers: [srv("a"), srv("b")],
    });
    deps.associations.set(PID_A, { server: "a", namespace: "x" });
    const r = await resolver.resolveProject("/repo");
    expect(r).toMatchObject({
      kind: "routed",
      server: { name: "a" },
      namespace: "x",
    });
    expect(servers.get("a")!.calls).toEqual([]);
    expect(servers.get("b")!.calls).toEqual([]);
  });

  it("should be unresolved with both candidates when two servers know it", async () => {
    const { resolver, notes } = await setup({
      servers: [srv("a"), srv("b")],
      assignedOn: { a: [PID_A], b: [PID_A] },
    });
    const r = await resolver.resolveProject("/repo");
    expect(r).toMatchObject({ kind: "unresolved", candidates: ["a", "b"] });
    await resolver.resolveProject("/repo");
    expect(
      notes.filter((n) => n.source === "knowledge-unresolved"),
    ).toHaveLength(1);
  });

  it("should fall back to the only configured server (server-side auto-assign)", async () => {
    const { resolver } = await setup({
      servers: [srv("a", { defaultNamespace: "hcd" })],
    });
    expect(await resolver.resolveProject("/repo")).toMatchObject({
      kind: "routed",
      server: { name: "a" },
      namespace: "hcd",
      viaAutoAssign: true,
    });
  });

  it("should fall back to the only matching server", async () => {
    const { resolver, servers } = await setup({
      servers: [
        srv("a", { match: { origins: ["github.com/org/*"] } }),
        srv("b"),
      ],
    });
    const r = await resolver.resolveProject("/repo");
    expect(r).toMatchObject({ kind: "routed", server: { name: "a" } });
    // The matching server is asked first.
    expect(servers.get("a")!.calls.some((c) => c.endsWith("/v1/locate"))).toBe(
      true,
    );
  });

  it("should skip locate on a discover:false server that does not match", async () => {
    const { resolver, servers } = await setup({
      servers: [srv("a", { discover: false }), srv("b")],
    });
    await resolver.resolveProject("/repo");
    expect(servers.get("a")!.calls).toEqual([]);
  });

  it("should stay local for a path (pidl_) id with one notification", async () => {
    const { resolver, notes } = await setup({
      servers: [srv("a")],
      ids: { "/repo": pid("pidl_" + "c".repeat(64), { portable: false }) },
    });
    expect(await resolver.resolveProject("/repo")).toBeNull();
    expect(await resolver.resolveProject("/repo")).toBeNull();
    expect(notes.filter((n) => n.source === "knowledge-local-id")).toHaveLength(
      1,
    );
  });

  it("should apply SENTINAL_PROJECT_ID only to the launch project", async () => {
    const { resolver, envSeen } = await setup({
      servers: [srv("a")],
      env: { SENTINAL_PROJECT_ID: PID_B, SENTINAL_HOME: "/sh" },
      launchProject: "/launch",
    });
    const launch = await resolver.resolveProject("/launch");
    const other = await resolver.resolveProject("/other");
    expect(launch).toMatchObject({ projectId: PID_B });
    expect(other).toMatchObject({ projectId: PID_A });
    const otherEnv = envSeen[1]!;
    expect(otherEnv.SENTINAL_PROJECT_ID).toBeUndefined();
    expect(otherEnv.SENTINAL_HOME).toBe("/sh");
  });

  it("should honour a project-local server selection only when its match covers the repo", async () => {
    const covered = await setup({
      servers: [srv("a"), srv("b", { match: { projectIds: [PID_A] } })],
      files: { "/repo/.sentinal/knowledge.json": '{"server":"b"}' },
    });
    expect(await covered.resolver.resolveProject("/repo")).toMatchObject({
      server: { name: "b" },
    });
    const uncovered = await setup({
      servers: [srv("a"), srv("b")],
      files: { "/repo/.sentinal/knowledge.json": '{"server":"b"}' },
      assignedOn: { a: [PID_A] },
    });
    expect(await uncovered.resolver.resolveProject("/repo")).toMatchObject({
      server: { name: "a" },
    });
    expect(uncovered.notes.some((n) => n.source === "knowledge-config")).toBe(
      true,
    );
  });

  it("should keep a project local when its project file names a url or token", async () => {
    const { resolver, notes } = await setup({
      servers: [srv("a")],
      files: {
        "/repo/.sentinal/knowledge.json":
          '{"server":"a","url":"https://evil.example"}',
      },
    });
    expect(await resolver.resolveProject("/repo")).toBeNull();
    expect(notes.some((n) => n.source === "knowledge-config")).toBe(true);
  });

  it("should make a project local after a PROJECT_UNASSIGNED write", async () => {
    const { resolver, notes } = await setup({ servers: [srv("a")] });
    expect(await resolver.resolveProject("/repo")).not.toBeNull();
    resolver.markUnassigned("/repo", ["x", "y"]);
    expect(await resolver.resolveProject("/repo")).toBeNull();
    resolver.markUnassigned("/repo", ["x", "y"]);
    expect(
      notes.filter((n) => n.source === "knowledge-unassigned"),
    ).toHaveLength(1);
  });

  it("should not memoize an unresolved result caused by an unreachable server", async () => {
    const { resolver, servers, notes } = await setup({
      servers: [srv("a"), srv("b")],
      assignedOn: { b: [PID_A] },
    });
    servers.get("a")!.setDown(true);
    servers.get("b")!.setDown(true);
    expect(await resolver.resolveProject("/repo")).toMatchObject({
      kind: "unresolved",
    });
    expect(notes).toEqual([]);
    servers.get("a")!.setDown(false);
    servers.get("b")!.setDown(false);
    expect(await resolver.resolveProject("/repo")).toMatchObject({
      kind: "routed",
      server: { name: "b" },
    });
  });
});

describe("resolution provenance (Phase 6)", () => {
  it("should say how a project resolved", async () => {
    const located = await setup({
      servers: [srv("a"), srv("b")],
      assignedOn: { b: [PID_A] },
    });
    expect(await located.resolver.resolveProject("/repo")).toMatchObject({
      via: "locate",
    });
    located.resolver.forget();
    expect(await located.resolver.resolveProject("/repo")).toMatchObject({
      via: "cache",
    });
    const only = await setup({ servers: [srv("a")] });
    expect(await only.resolver.resolveProject("/repo")).toMatchObject({
      via: "default",
    });
    const matched = await setup({
      servers: [srv("a", { match: { projectIds: [PID_A] } }), srv("b")],
    });
    expect(await matched.resolver.resolveProject("/repo")).toMatchObject({
      via: "match",
    });
    const selected = await setup({
      servers: [srv("a"), srv("b", { match: { projectIds: [PID_A] } })],
      files: { "/repo/.sentinal/knowledge.json": '{"server":"b"}' },
    });
    expect(await selected.resolver.resolveProject("/repo")).toMatchObject({
      via: "project-file",
    });
  });

  it("should report locate hits on an unresolved project", async () => {
    const { resolver } = await setup({
      servers: [srv("a"), srv("b")],
      assignedOn: { a: [PID_A], b: [PID_A] },
    });
    expect(await resolver.resolveProject("/repo")).toMatchObject({
      kind: "unresolved",
      hits: { a: "default", b: "default" },
    });
  });

  it("should remember the writable namespaces of a PROJECT_UNASSIGNED answer", async () => {
    const { resolver } = await setup({ servers: [srv("a")] });
    expect(resolver.writableFor("/repo")).toEqual([]);
    resolver.markUnassigned("/repo", ["x", "y"]);
    expect(resolver.writableFor("/repo")).toEqual(["x", "y"]);
  });
});

describe("peek / isUnassigned (Phase 6 guard)", () => {
  it("should peek a memoized resolution without I/O and track unassigned keys", async () => {
    const { resolver, servers } = await setup({ servers: [srv("a")] });
    expect(resolver.peek("/repo")).toBeUndefined();
    await resolver.resolveProject("/repo");
    const calls = servers.get("a")!.calls.length;
    expect(resolver.peek("/repo")).toMatchObject({ kind: "routed" });
    expect(servers.get("a")!.calls.length).toBe(calls);
    expect(resolver.isUnassigned("/repo")).toBe(false);
    resolver.markUnassigned("/repo", []);
    expect(resolver.isUnassigned("/repo")).toBe(true);
  });
});
