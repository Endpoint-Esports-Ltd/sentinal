import { describe, it, expect } from "bun:test";
import { fakeServer } from "./fake-server.js";

describe("fakeServer", () => {
  it("should serve the in-memory app, record calls and simulate outages", async () => {
    const s = await fakeServer();
    const r = await s.fetch("http://k.test/v1/meta", {
      headers: { authorization: "Bearer alice" },
    });
    expect(r.status).toBe(200);
    expect(s.calls).toEqual(["GET /v1/meta"]);
    s.setDown(true);
    await expect(s.fetch("http://k.test/v1/meta")).rejects.toThrow();
    s.setDown(false);
    s.failNext(503);
    expect((await s.fetch("http://k.test/v1/meta")).status).toBe(503);
    expect((await s.fetch("http://k.test/v1/meta")).status).not.toBe(503);
  });
});
