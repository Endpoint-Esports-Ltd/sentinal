import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { PID_A, PID_B, obs } from "../server/testing/app-fixture.js";
import { AssociationCache } from "./associations.js";
import { assignProject, writableNamespaces } from "./assign.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp } from "./http.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

const SERVER = {
  name: "team",
  url: "http://k.test",
  discover: true,
  defaultNamespace: "hcd",
};

async function setup(bearer = "alice") {
  tmp = realpathSync(makeTmpDir());
  const s = await fakeServer();
  const http = new KnowledgeHttp(SERVER, () => bearer, {
    fetch: s.fetch,
    sleep: async () => {},
  });
  const associations = new AssociationCache({
    path: join(tmp, "assoc.json"),
    ttlMs: 60_000,
  });
  return { s, http, associations };
}

describe("assignProject", () => {
  it("should assign and cache the association (0600)", async () => {
    const { http, associations } = await setup();
    const r = await assignProject({
      server: SERVER,
      http,
      associations,
      projectId: PID_B,
      displayName: "github.com/org/b",
      namespace: "default",
    });
    expect(r).toEqual({ ok: true, status: "assigned", namespace: "default" });
    expect(associations.get(PID_B)).toMatchObject({
      server: "team",
      namespace: "default",
    });
    expect(statSync(join(tmp, "assoc.json")).mode & 0o777).toBe(0o600);
  });

  it("should report unchanged and keep the association", async () => {
    const { http, associations } = await setup();
    const args = {
      server: SERVER,
      http,
      associations,
      projectId: PID_B,
      displayName: null,
      namespace: "default",
    };
    await assignProject(args);
    expect(await assignProject(args)).toMatchObject({ status: "unchanged" });
  });

  it("should refuse a project already assigned elsewhere without caching", async () => {
    const { s, http, associations } = await setup();
    await http.createObservation(PID_A, obs());
    await s.call("PUT", "/v1/admin/namespaces/other", {
      as: "admin",
      body: {},
    });
    const r = await assignProject({
      server: SERVER,
      http,
      associations,
      projectId: PID_A,
      displayName: null,
      namespace: "other",
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.message).toContain("already assigned");
    expect(associations.get(PID_A)).toBeNull();
  });

  it("should not leak existence for an unknown namespace", async () => {
    const { http, associations } = await setup();
    const r = await assignProject({
      server: SERVER,
      http,
      associations,
      projectId: PID_B,
      displayName: null,
      namespace: "nope",
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.message).toContain("not found or not writable");
  });

  it("should fail with no cache write when the server is unreachable", async () => {
    const { s, http, associations } = await setup();
    s.setDown(true);
    const r = await assignProject({
      server: SERVER,
      http,
      associations,
      projectId: PID_B,
      displayName: null,
      namespace: "default",
    });
    expect(r.ok).toBe(false);
    expect(associations.get(PID_B)).toBeNull();
  });
});

describe("writableNamespaces", () => {
  it("should offer exactly the namespaces the server lists as writable", async () => {
    const { s, http } = await setup();
    await s.addNamespace("t1", "team-b");
    expect(await writableNamespaces(http, PID_A)).toEqual([
      "default",
      "team-b",
    ]);
    expect(s.calls).toContain("GET /v1/namespaces");
    expect(s.calls).not.toContain("GET /v1/admin/namespaces");
  });

  it("should apply the project to a project-restricted token", async () => {
    const { http } = await setup("narrow");
    expect(await writableNamespaces(http, PID_A)).toEqual(["default"]);
    expect(await writableNamespaces(http, PID_B)).toEqual([]);
  });

  it("should offer nothing when the server cannot answer", async () => {
    const { s, http } = await setup();
    s.setDown(true);
    expect(await writableNamespaces(http, PID_A)).toEqual([]);
    const refused = await setup("nobody");
    expect(await writableNamespaces(refused.http, PID_A)).toEqual([]);
  });
});
