import { describe, it, expect } from "bun:test";
import * as rows from "./backend-rows.js";

// Behaviour is covered end to end through `createKnowledgeClient` in
// backend.test.ts (get / update / delete describe blocks).
describe("backend-rows", () => {
  it("should export the row operations", () => {
    expect(typeof rows.getObservations).toBe("function");
    expect(typeof rows.updateObservation).toBe("function");
    expect(typeof rows.deleteObservation).toBe("function");
  });
});
