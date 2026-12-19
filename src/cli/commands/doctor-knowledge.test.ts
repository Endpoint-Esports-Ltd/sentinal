import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { fakeServer } from "../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../knowledge/client/http.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { cliTestDeps } from "./knowledge/cli-fixture.js";
import { knowledgeDoctorLines } from "./doctor-knowledge.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

const v3 = (ok: boolean) => async () => ({ transformersV3: ok });

async function setup(token = "alice") {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  return { server, repo, cli: cliTestDeps(tmp, repo, server, token) };
}

describe("knowledgeDoctorLines", () => {
  it("should print one local-mode line without a server", async () => {
    const { cli } = await setup();
    const r = await knowledgeDoctorLines({
      cli: { ...cli, env: { SENTINAL_HOME: tmp } },
      embedder: v3(true),
    });
    expect(r.lines).toContain("Knowledge: local mode (no server configured)");
    expect(r.problems).toEqual([]);
  });

  it("should report reachability, auth and the route", async () => {
    const { cli } = await setup();
    const r = await knowledgeDoctorLines({ cli, embedder: v3(true) });
    const out = r.lines.join("\n");
    expect(out).toContain("reachable (protocol 1");
    expect(out).toContain("auth: ok");
    expect(out).toContain("route: env/");
    expect(r.problems).toEqual([]);
  });

  it("should fail on another protocol", async () => {
    const { cli, server } = await setup();
    const fetch: typeof server.fetch = async (input, init) => {
      const res = await server.fetch(input, init);
      if (
        !String(input instanceof Request ? input.url : input).endsWith(
          "/v1/meta",
        )
      ) {
        return res;
      }
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, protocol: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const r = await knowledgeDoctorLines({
      cli: { ...cli, fetch },
      embedder: v3(true),
    });
    expect(r.problems.join("\n")).toContain("protocol 2");
  });

  it("should warn about a non-portable project id and unauthorized tokens", async () => {
    const { cli } = await setup("nobody-at-all");
    const r = await knowledgeDoctorLines({
      cli: {
        ...cli,
        portableId: () =>
          ({
            id: "pidl_" + "c".repeat(64),
            source: "path",
            displayName: null,
            portable: false,
            forkAmbiguous: false,
            idFile: "absent",
            warnings: [],
          }) as PortableProjectId,
      },
      embedder: v3(true),
    });
    const out = r.lines.join("\n");
    expect(out).toContain("no portable project id");
    expect(r.problems.join("\n")).toContain("unauthorized");
  });

  it("should warn when transformers v3 is missing and print coverage", async () => {
    const { cli } = await setup();
    const store = new MemoryStore(cli.dbPath);
    store.insertObservation({
      sessionId: "s",
      projectPath: "/p",
      timestamp: Date.now(),
      type: "decision",
      title: "t",
      content: "c",
      filePaths: [],
      tags: [],
      metadata: {},
    });
    store.close();
    const r = await knowledgeDoctorLines({
      cli: { ...cli, env: { SENTINAL_HOME: tmp } },
      embedder: v3(false),
    });
    const out = r.lines.join("\n");
    expect(out).toContain("vector search falls back to FTS only");
    expect(out).toContain("Vector coverage: PARTIAL");
    expect(r.problems).toEqual([]);
  });
});
