import { describe, it, expect } from "bun:test";
import { createServerHandles } from "./client-servers.js";
import { principalScope } from "./token.js";

const config = {
  servers: [
    { name: "a", url: "https://a.example", tokenEnv: "TOK", discover: true },
  ],
  associationTtlMs: 1,
  mode: "auto" as const,
  errors: [],
};

describe("createServerHandles", () => {
  it("should build one http client per server and a scope from the bearer", () => {
    const env: Record<string, string> = { TOK: "t1" };
    const reconnects: string[] = [];
    const h = createServerHandles({
      config,
      env,
      readFile: () => null,
      home: "/h",
      now: () => 0,
      onReconnect: (name) => reconnects.push(name),
    });
    const a = h("a")!;
    expect(a.server.name).toBe("a");
    expect(h("a")!.http).toBe(a.http);
    expect(a.scope).toBe(principalScope("https://a.example", "t1"));
    env.TOK = "t2";
    expect(h("a")!.scope).toBe(principalScope("https://a.example", "t2"));
    expect(h("nope")).toBeNull();
  });
});
