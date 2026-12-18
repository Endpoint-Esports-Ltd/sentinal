import { describe, expect, it } from "bun:test";
import { isBoundedWrite, withWriteTimeout } from "./write-timeout.js";

describe("isBoundedWrite", () => {
  it("should bound non-GET routes except admin ones", () => {
    expect(isBoundedWrite("POST", "/v1/projects/{pid}/observations")).toBe(
      true,
    );
    expect(
      isBoundedWrite("PATCH", "/v1/projects/{pid}/observations/{id}"),
    ).toBe(true);
    expect(
      isBoundedWrite("DELETE", "/v1/projects/{pid}/observations/{id}"),
    ).toBe(true);
    expect(isBoundedWrite("POST", "/v1/projects/{pid}/search")).toBe(true);
    expect(isBoundedWrite("GET", "/v1/projects/{pid}/observations")).toBe(
      false,
    );
    expect(isBoundedWrite("HEAD", "/v1/projects/{pid}/observations")).toBe(
      false,
    );
    expect(isBoundedWrite("POST", "/v1/projects/{pid}/admin/purge")).toBe(
      false,
    );
    expect(isBoundedWrite("POST", "/v1/admin/maintain")).toBe(false);
  });
});

describe("withWriteTimeout", () => {
  it("should pass a timely response through", async () => {
    const r = await withWriteTimeout(1_000, async () => new Response("ok"));
    expect(await r.text()).toBe("ok");
  });

  it("should answer 503 WRITE_TIMEOUT when work never settles", async () => {
    const r = await withWriteTimeout(20, () => new Promise<never>(() => {}));
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toBe("WRITE_TIMEOUT");
  });

  it("should propagate a rejection", async () => {
    await expect(
      withWriteTimeout(1_000, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
