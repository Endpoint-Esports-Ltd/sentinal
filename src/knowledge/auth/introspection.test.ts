import { describe, expect, it } from "bun:test";
import { createIntrospector } from "./introspection.js";
import { isAuthFailure } from "./principal.js";

const ISS = "https://idp.example.test";
const ENDPOINT = `${ISS}/oauth/v2/introspect`;
const NOW = 1_800_000_000_000;
const PAT = "opaque-pat-value-1234567890";

type Responder = (
  form: URLSearchParams,
  headers: Headers,
) => Response | Promise<Response>;

function idp(responder: Responder) {
  const s = {
    calls: 0,
    bodies: [] as string[],
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      s.calls++;
      const body = String(init?.body ?? "");
      s.bodies.push(body);
      return responder(new URLSearchParams(body), new Headers(init?.headers));
    }) as unknown as typeof fetch,
  };
  return s;
}

const active = (extra: Record<string, unknown> = {}) =>
  Response.json({
    active: true,
    iss: ISS,
    aud: ["knowledge-api"],
    sub: "u1",
    exp: NOW / 1000 + 3600,
    ...extra,
  });

function make(
  s: ReturnType<typeof idp>,
  over: Record<string, unknown> = {},
  clock = { t: NOW },
) {
  return createIntrospector({
    endpoint: ENDPOINT,
    clientId: "client:id",
    clientSecret: "s3cr3t",
    issuer: ISS,
    audience: "knowledge-api",
    fetch: s.fetch,
    now: () => clock.t,
    ...over,
  });
}

describe("createIntrospector", () => {
  it("should POST the token with client_secret_basic credentials", async () => {
    let seen: { form?: URLSearchParams; headers?: Headers } = {};
    const s = idp((form, headers) => {
      seen = { form, headers };
      return active();
    });
    const r = await make(s).introspect(PAT);
    expect(isAuthFailure(r as never)).toBe(false);
    expect(seen.form?.get("token")).toBe(PAT);
    expect(seen.form?.get("token_type_hint")).toBe("access_token");
    expect(seen.headers?.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const basic = Buffer.from("client%3Aid:s3cr3t").toString("base64");
    expect(seen.headers?.get("authorization")).toBe(`Basic ${basic}`);
  });

  it("should cache an active result and serve it without refetching", async () => {
    const s = idp(() => active());
    const i = make(s);
    await i.introspect(PAT);
    await i.introspect(PAT);
    expect(s.calls).toBe(1);
  });

  it("should single-flight concurrent introspections of the same token", async () => {
    const s = idp(() => active());
    const i = make(s);
    await Promise.all([
      i.introspect(PAT),
      i.introspect(PAT),
      i.introspect(PAT),
    ]);
    expect(s.calls).toBe(1);
  });

  it("should never serve a cached result past the token's exp", async () => {
    const s = idp(() => active({ exp: NOW / 1000 + 5 }));
    const clock = { t: NOW };
    const i = make(s, { ttlMs: 60_000 }, clock);
    await i.introspect(PAT);
    clock.t = NOW + 6_000;
    await i.introspect(PAT);
    expect(s.calls).toBe(2);
  });

  it("should reject inactive tokens and cache that briefly", async () => {
    const s = idp(() => Response.json({ active: false }));
    const clock = { t: NOW };
    const i = make(s, { negativeTtlMs: 10_000 }, clock);
    const r = await i.introspect(PAT);
    expect(r).toMatchObject({ ok: false, status: 401, error: "invalid_token" });
    await i.introspect(PAT);
    expect(s.calls).toBe(1);
    clock.t = NOW + 10_001;
    await i.introspect(PAT);
    expect(s.calls).toBe(2);
  });

  it("should require aud when an audience is configured", async () => {
    expect(
      (await make(idp(() => active({ aud: undefined }))).introspect(PAT)).ok,
    ).toBe(false);
    expect(
      (await make(idp(() => active({ aud: "other" }))).introspect(PAT)).ok,
    ).toBe(false);
  });

  it("should reject a foreign issuer and expired claims", async () => {
    expect(
      (
        await make(idp(() => active({ iss: "https://evil.test" }))).introspect(
          PAT,
        )
      ).ok,
    ).toBe(false);
    expect(
      (await make(idp(() => active({ exp: NOW / 1000 - 120 }))).introspect(PAT))
        .ok,
    ).toBe(false);
  });

  it("should map outages and HTTP errors to an uncached 503", async () => {
    let down = true;
    const s = idp(() =>
      down ? new Response("boom", { status: 502 }) : active(),
    );
    const i = make(s);
    expect(await i.introspect(PAT)).toMatchObject({
      ok: false,
      status: 503,
      error: "temporarily_unavailable",
    });
    down = false;
    expect((await i.introspect(PAT)).ok).toBe(true);
  });

  it("should never log or expose the token or the client secret", async () => {
    const logs: string[] = [];
    const s = idp(() => new Response("no", { status: 401 }));
    const i = make(s, {
      log: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    });
    const r = await i.introspect(PAT);
    const all = JSON.stringify(r) + logs.join("\n");
    expect(all).not.toContain(PAT);
    expect(all).not.toContain("s3cr3t");
    expect(logs.length).toBeGreaterThan(0);
  });

  it("should evict the oldest entries beyond maxEntries", async () => {
    const s = idp(() => active());
    const i = make(s, { maxEntries: 2 });
    await i.introspect("t1");
    await i.introspect("t2");
    await i.introspect("t3");
    await i.introspect("t1");
    expect(s.calls).toBe(4);
  });

  it("should report a missing endpoint as a 401 misconfiguration, logged once", async () => {
    const logs: unknown[] = [];
    const i = createIntrospector({
      endpoint: async () => undefined,
      clientId: "c",
      clientSecret: "s",
      fetch: idp(() => active()).fetch,
      log: (...a: unknown[]) => logs.push(a),
    });
    expect(await i.introspect(PAT)).toMatchObject({
      ok: false,
      status: 401,
      error: "invalid_token",
    });
    await i.introspect(PAT);
    expect(logs).toHaveLength(1);
  });
});
