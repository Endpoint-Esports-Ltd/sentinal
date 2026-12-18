import { describe, it, expect, afterEach } from "bun:test";
import { MemoryStore } from "../../memory/store.js";
import { newUuidV7 } from "../protocol/index.js";
import { PID_A, obs } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp } from "./http.js";
import { syncNotifications } from "./notify-sync.js";

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

async function setup() {
  const server = await fakeServer();
  const store = new MemoryStore(":memory:");
  stores.push(store);
  const http = new KnowledgeHttp(
    { name: "team", url: "http://k" },
    () => "alice",
    {
      fetch: server.fetch,
      sleep: async () => {},
    },
  );
  await http.createObservation(PID_A, obs());
  const post = (title: string, as = "bob") =>
    server.call("POST", `/v1/projects/${PID_A}/notifications`, {
      as,
      body: { uid: newUuidV7(), type: "warning", title, message: "m" },
    });
  const r = {
    projectKey: "/repo",
    route: "team",
    projectId: PID_A,
    namespace: "default",
    http,
    scope: "s1",
  };
  const deps = { db: store.getRawDb(), store };
  const local = () =>
    store.getNotifications({ projectPath: "/repo", unread: true });
  return { server, store, http, post, r, deps, local };
}

describe("syncNotifications", () => {
  it("should mirror an unread server notification exactly once", async () => {
    const { post, r, deps, local } = await setup();
    await post("deploy freeze");
    expect((await syncNotifications(deps, r)).inserted).toBe(1);
    expect((await syncNotifications(deps, r)).inserted).toBe(0);
    const rows = local();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: "deploy freeze",
      source: "knowledge-server",
      projectPath: "/repo",
    });
    expect(rows[0]!.message).toContain("[from bob]");
  });

  it("should push the local read state to the server once", async () => {
    const { server, post, r, deps, store, http } = await setup();
    await post("one");
    await syncNotifications(deps, r);
    store.markNotificationRead(
      store.getNotifications({ projectPath: "/repo" })[0]!.id,
    );
    expect((await syncNotifications(deps, r)).pushed).toBe(1);
    expect(await http.listNotifications(PID_A)).toHaveLength(0);
    const reads = () =>
      server.calls.filter((c) => c === "POST /v1/notifications/read").length;
    const n = reads();
    await syncNotifications(deps, r);
    expect(reads()).toBe(n);
  });

  it("should mirror namespace-global notifications", async () => {
    const { server, r, deps, local } = await setup();
    await server.call("POST", "/v1/namespaces/default/notifications", {
      as: "admin",
      body: { uid: newUuidV7(), type: "info", title: "maintenance" },
    });
    await syncNotifications(deps, r);
    expect(local().map((n) => n.title)).toEqual(["maintenance"]);
  });

  it("should not throw and insert nothing when the server is down", async () => {
    const { server, post, r, deps, local } = await setup();
    await post("x");
    server.setDown(true);
    expect(await syncNotifications(deps, r)).toEqual({
      inserted: 0,
      pushed: 0,
    });
    expect(local()).toHaveLength(0);
  });
});
