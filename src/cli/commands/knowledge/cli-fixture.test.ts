import { describe, it, expect } from "bun:test";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { PID_A } from "../../../knowledge/server/testing/app-fixture.js";
import { cliTestDeps } from "./cli-fixture.js";

describe("cliTestDeps", () => {
  it("should point the implicit server at the fake and pin the project id", async () => {
    const server = await fakeServer();
    const d = cliTestDeps("/t", "/t/repo", server, "bob");
    expect(d.env.SENTINAL_KNOWLEDGE_TOKEN).toBe("bob");
    expect(d.dbPath).toBe("/t/memory.db");
    expect(d.portableId!("/t/repo", {}).id).toBe(PID_A);
    expect(d.projectKey!("/t/repo")).toBe("/t/repo");
  });
});
