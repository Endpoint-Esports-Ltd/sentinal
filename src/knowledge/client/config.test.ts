import { describe, it, expect } from "bun:test";
import {
  loadClientConfig,
  readProjectSelection,
  serverCoversProject,
  configHome,
} from "./config.js";

const PID = "pid1_" + "a".repeat(64);
const files = (m: Record<string, string>) => (p: string) => m[p] ?? null;
const home = () => "/home/u";

describe("loadClientConfig", () => {
  it("should return no servers and no errors when nothing is configured", () => {
    const c = loadClientConfig({ env: {}, readFile: files({}), homedir: home });
    expect(c.servers).toEqual([]);
    expect(c.errors).toEqual([]);
    expect(c.mode).toBe("auto");
  });

  it("should read $SENTINAL_HOME/knowledge.json", () => {
    const c = loadClientConfig({
      env: { SENTINAL_HOME: "/sh" },
      readFile: files({
        "/sh/knowledge.json": JSON.stringify({
          servers: [
            {
              name: "team",
              url: "https://k.example.com",
              tokenEnv: "TEAM_TOKEN",
              match: { origins: ["github.com/org/*"] },
              defaultNamespace: "endpoint",
            },
          ],
          visibility: { autoCapture: "team" },
        }),
      }),
      homedir: home,
    });
    expect(c.errors).toEqual([]);
    expect(c.servers).toHaveLength(1);
    expect(c.servers[0]!.name).toBe("team");
    expect(c.servers[0]!.discover).toBe(true);
    expect(c.visibility?.autoCapture).toBe("team");
  });

  it("should prefer SENTINAL_KNOWLEDGE_CONFIG over the home file", () => {
    const c = loadClientConfig({
      env: { SENTINAL_KNOWLEDGE_CONFIG: "/x.json" },
      readFile: files({
        "/x.json": JSON.stringify({
          servers: [{ name: "a", url: "http://127.0.0.1:9" }],
        }),
        "/home/u/.sentinal/knowledge.json": JSON.stringify({
          servers: [{ name: "b", url: "http://127.0.0.1:8" }],
        }),
      }),
      homedir: home,
    });
    expect(c.servers.map((s) => s.name)).toEqual(["a"]);
  });

  it("should append the implicit env server from SENTINAL_KNOWLEDGE_URL", () => {
    const c = loadClientConfig({
      env: {
        SENTINAL_KNOWLEDGE_URL: "https://k.example.com/",
        SENTINAL_KNOWLEDGE_TOKEN: "secret",
        SENTINAL_KNOWLEDGE_NAMESPACE: "hcd",
      },
      readFile: files({}),
      homedir: home,
    });
    expect(c.servers).toHaveLength(1);
    expect(c.servers[0]).toMatchObject({
      name: "env",
      url: "https://k.example.com",
      tokenEnv: "SENTINAL_KNOWLEDGE_TOKEN",
      defaultNamespace: "hcd",
      implicit: true,
    });
  });

  it("should use SENTINAL_KNOWLEDGE_TOKEN_FILE for the implicit server", () => {
    const c = loadClientConfig({
      env: {
        SENTINAL_KNOWLEDGE_URL: "https://k.example.com",
        SENTINAL_KNOWLEDGE_TOKEN_FILE: "/run/tok",
      },
      readFile: files({}),
      homedir: home,
    });
    expect(c.servers[0]!.tokenFile).toBe("/run/tok");
  });

  it("should disable every server in local mode", () => {
    const c = loadClientConfig({
      env: {
        SENTINAL_KNOWLEDGE_MODE: "local",
        SENTINAL_KNOWLEDGE_URL: "https://k.example.com",
      },
      readFile: files({}),
      homedir: home,
    });
    expect(c.servers).toEqual([]);
    expect(c.mode).toBe("local");
  });

  it("should report an error and no servers for an invalid config", () => {
    for (const raw of [
      "{not json",
      JSON.stringify({
        servers: [
          { name: "a", url: "https://x.example", token: "t", tokenEnv: "E" },
        ],
      }),
      JSON.stringify({
        servers: [
          { name: "a", url: "https://x.example" },
          { name: "a", url: "https://y.example" },
        ],
      }),
      JSON.stringify({ servers: [{ name: "a", url: "http://x.example" }] }),
    ]) {
      const c = loadClientConfig({
        env: {},
        readFile: files({ "/home/u/.sentinal/knowledge.json": raw }),
        homedir: home,
      });
      expect(c.servers).toEqual([]);
      expect(c.errors.length).toBeGreaterThan(0);
    }
  });

  it("should never put a token value into an error message", () => {
    const c = loadClientConfig({
      env: {},
      readFile: files({
        "/home/u/.sentinal/knowledge.json": JSON.stringify({
          servers: [
            {
              name: "a",
              url: "https://x.example",
              token: "SUPERSECRET",
              tokenEnv: "E",
            },
          ],
        }),
      }),
      homedir: home,
    });
    expect(c.errors.join("\n")).not.toContain("SUPERSECRET");
  });

  it("should warn once in remote mode when no server is configured", () => {
    const c = loadClientConfig({
      env: { SENTINAL_KNOWLEDGE_MODE: "remote" },
      readFile: files({}),
      homedir: home,
    });
    expect(c.mode).toBe("remote");
    expect(c.errors.join(" ")).toContain("remote");
  });

  it("should allow loopback http and reject plain http elsewhere", () => {
    const ok = loadClientConfig({
      env: { SENTINAL_KNOWLEDGE_URL: "http://localhost:7777" },
      readFile: files({}),
      homedir: home,
    });
    expect(ok.servers).toHaveLength(1);
    const bad = loadClientConfig({
      env: { SENTINAL_KNOWLEDGE_URL: "http://k.example.com" },
      readFile: files({}),
      homedir: home,
    });
    expect(bad.servers).toHaveLength(0);
    expect(bad.errors.length).toBe(1);
  });
});

describe("readProjectSelection", () => {
  it("should return nothing when the project has no file", () => {
    expect(readProjectSelection("/repo", files({}))).toEqual({});
  });

  it("should read the server name", () => {
    expect(
      readProjectSelection(
        "/repo",
        files({ "/repo/.sentinal/knowledge.json": '{"server":"team"}' }),
      ),
    ).toEqual({ server: "team" });
  });

  it("should be a hard error when the file names a url, token or login", () => {
    for (const key of ["url", "token", "tokenEnv", "tokenFile", "login"]) {
      const r = readProjectSelection(
        "/repo",
        files({
          "/repo/.sentinal/knowledge.json": JSON.stringify({
            server: "team",
            [key]: "x",
          }),
        }),
      );
      expect(r.server).toBeUndefined();
      expect(r.error).toContain(key);
    }
  });

  it("should be an error for any other unknown key or bad JSON", () => {
    expect(
      readProjectSelection(
        "/repo",
        files({ "/repo/.sentinal/knowledge.json": '{"servers":[]}' }),
      ).error,
    ).toBeDefined();
    expect(
      readProjectSelection(
        "/repo",
        files({ "/repo/.sentinal/knowledge.json": "{" }),
      ).error,
    ).toBeDefined();
  });
});

describe("serverCoversProject", () => {
  const base = { name: "s", url: "https://x", discover: true };
  it("should never cover a project when the server has no match", () => {
    expect(
      serverCoversProject(base, { projectId: PID, displayName: "a/b" }),
    ).toBe(false);
  });
  it("should cover by project id or origin glob", () => {
    expect(
      serverCoversProject(
        { ...base, match: { projectIds: [PID] } },
        { projectId: PID, displayName: null },
      ),
    ).toBe(true);
    expect(
      serverCoversProject(
        { ...base, match: { origins: ["github.com/org/*"] } },
        { projectId: PID, displayName: "github.com/org/repo" },
      ),
    ).toBe(true);
    expect(
      serverCoversProject(
        { ...base, match: { origins: ["github.com/org/*"] } },
        { projectId: PID, displayName: "github.com/other/repo" },
      ),
    ).toBe(false);
  });
});

describe("configHome", () => {
  it("should use SENTINAL_HOME, else ~/.sentinal", () => {
    expect(configHome({ SENTINAL_HOME: "/sh" }, home)).toBe("/sh");
    expect(configHome({}, home)).toBe("/home/u/.sentinal");
  });
});
