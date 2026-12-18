import { describe, it, expect } from "bun:test";
import {
  KnowledgeConfigSchema,
  ProjectKnowledgeFileSchema,
  ServerEntrySchema,
  isAllowedServerUrl,
} from "./client-config.js";

describe("client-config schemas", () => {
  it("should accept a minimal server and default discover to true", () => {
    const s = ServerEntrySchema.parse({ name: "a", url: "https://k.example" });
    expect(s.discover).toBe(true);
  });

  it("should reject two credential sources", () => {
    expect(
      ServerEntrySchema.safeParse({
        name: "a",
        url: "https://k.example",
        token: "t",
        login: true,
      }).success,
    ).toBe(false);
  });

  it("should reject duplicate server names", () => {
    expect(
      KnowledgeConfigSchema.safeParse({
        servers: [
          { name: "a", url: "https://x.example" },
          { name: "a", url: "https://y.example" },
        ],
      }).success,
    ).toBe(false);
  });

  it("should strip unknown top-level keys for forward compatibility", () => {
    const c = KnowledgeConfigSchema.parse({ servers: [], future: 1 });
    expect("future" in c).toBe(false);
  });

  it("should allow https and loopback http only, never userinfo", () => {
    expect(isAllowedServerUrl("https://k.example")).toBe(true);
    expect(isAllowedServerUrl("http://127.0.0.1:9")).toBe(true);
    expect(isAllowedServerUrl("http://localhost")).toBe(true);
    expect(isAllowedServerUrl("http://k.example")).toBe(false);
    expect(isAllowedServerUrl("https://u:p@k.example")).toBe(false);
    expect(isAllowedServerUrl("nope")).toBe(false);
  });

  it("should accept only {server} in a project-local file", () => {
    expect(ProjectKnowledgeFileSchema.safeParse({ server: "a" }).success).toBe(
      true,
    );
    expect(
      ProjectKnowledgeFileSchema.safeParse({ server: "a", url: "x" }).success,
    ).toBe(false);
  });
});
