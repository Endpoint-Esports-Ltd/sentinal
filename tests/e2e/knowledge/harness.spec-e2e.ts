// Self-tests for the knowledge E2E harness (Phase 8 of the distributed
// knowledge server plan). No Docker, no model, no server: these run in a few
// seconds and guard the pieces every scenario relies on — env scrubbing and
// containment, the phase8- name guard, the fault proxy and the device-flow IdP.
//
// Run: bun test ./tests/e2e/knowledge/harness.spec-e2e.ts
// (NOT discovered by a bare `bun test`: `.spec-e2e.ts` is excluded.)

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertKnowledgeEnvContained,
  freePort,
  scrubKnowledgeEnv,
} from "./gate.ts";
import { assertPhase8Name, PHASE8_PREFIX } from "./pg.ts";
import { startFaultProxy, type FaultProxy } from "./proxy.ts";
import { startDeviceIdp, type DeviceIdp } from "./idp.ts";
import { decodeJwtClaims } from "./idp.ts";

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

describe("knowledge E2E harness — env", () => {
  it("should strip every inherited knowledge, database and OpenCode variable", () => {
    const env = scrubKnowledgeEnv({
      PATH: "/usr/bin",
      SENTINAL_KNOWLEDGE_URL: "https://real.example.com",
      SENTINAL_KNOWLEDGE_TOKEN: "secret",
      SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: "postgres://real",
      SENTINAL_PROJECT_ID: "pid1_x",
      DATABASE_URL: "postgres://real",
      PGHOST: "db.example.com",
      OPENCODE: "1",
      OPENCODE_PID: "42",
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("should refuse a non-loopback knowledge url", () => {
    const root = mkdtempSync(join(tmpdir(), "p8-harness-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    expect(() =>
      assertKnowledgeEnvContained(
        { SENTINAL_KNOWLEDGE_URL: "https://knowledge.example.com" },
        [root],
      ),
    ).toThrow(/loopback/);
    expect(() =>
      assertKnowledgeEnvContained(
        { SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:1234" },
        [root],
      ),
    ).not.toThrow();
  });

  it("should refuse a database url that is not loopback", () => {
    expect(() =>
      assertKnowledgeEnvContained(
        {
          SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL:
            "postgres://u:p@db.example.com:5432/x",
        },
        [],
      ),
    ).toThrow(/loopback/);
  });

  it("should refuse outbox, config and token paths outside the allowed roots", () => {
    const root = mkdtempSync(join(tmpdir(), "p8-harness-"));
    stops.push(() => rmSync(root, { recursive: true, force: true }));
    for (const key of [
      "SENTINAL_KNOWLEDGE_OUTBOX_DIR",
      "SENTINAL_KNOWLEDGE_CONFIG",
      "SENTINAL_KNOWLEDGE_TOKEN_FILE",
      "SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE",
    ]) {
      expect(() =>
        assertKnowledgeEnvContained({ [key]: "/etc/elsewhere" }, [root]),
      ).toThrow(key);
      expect(() =>
        assertKnowledgeEnvContained({ [key]: join(root, "x") }, [root]),
      ).not.toThrow();
    }
  });

  it("should hand out a free loopback port", async () => {
    const port = await freePort();
    const srv = Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok"),
    });
    stops.push(() => srv.stop(true));
    expect(srv.port).toBe(port);
  });
});

describe("knowledge E2E harness — docker names", () => {
  it("should accept only phase8- names", () => {
    expect(PHASE8_PREFIX).toBe("phase8-");
    expect(() => assertPhase8Name("phase8-knowledge-pg-1")).not.toThrow();
    expect(() => assertPhase8Name("knowledge-pg")).toThrow(/phase8-/);
    expect(() => assertPhase8Name("sentinal-p6-pg")).toThrow(/phase8-/);
  });
});

describe("knowledge E2E harness — fault proxy", () => {
  async function upstream(): Promise<{ url: string; writes: string[] }> {
    const writes: string[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method === "POST") {
          writes.push(await req.text());
          return Response.json({ id: writes.length }, { status: 201 });
        }
        return Response.json({ ok: true, path: new URL(req.url).pathname });
      },
    });
    stops.push(() => srv.stop(true));
    return { url: `http://127.0.0.1:${srv.port}`, writes };
  }

  async function proxy(target: string): Promise<FaultProxy> {
    const p = await startFaultProxy(target);
    stops.push(() => p.stop());
    return p;
  }

  it("should forward requests in pass mode", async () => {
    const up = await upstream();
    const p = await proxy(up.url);
    const r = await fetch(`${p.url}/v1/meta?x=1`);
    expect(await r.json()).toEqual({ ok: true, path: "/v1/meta" });
  });

  it("should fail every request in down mode", async () => {
    const up = await upstream();
    const p = await proxy(up.url);
    p.setMode("down");
    const r = await fetch(`${p.url}/v1/meta`).catch(() => null);
    expect(r === null || r.status >= 500).toBe(true);
    expect(up.writes).toHaveLength(0);
  });

  it("should commit the next write upstream but answer 503 WRITE_TIMEOUT", async () => {
    const up = await upstream();
    const p = await proxy(up.url);
    p.timeoutNextWrite("/observations");
    const body = JSON.stringify({ uid: "u-1" });
    const first = await fetch(`${p.url}/v1/projects/p/observations`, {
      method: "POST",
      body,
    });
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ error: "WRITE_TIMEOUT" });
    expect(up.writes).toEqual([body]);
    const second = await fetch(`${p.url}/v1/projects/p/observations`, {
      method: "POST",
      body,
    });
    expect(second.status).toBe(201);
    expect(p.forwardedWrites("/observations")).toEqual([body, body]);
  });

  it("should answer 503 WRITE_TIMEOUT without forwarding while writes are held", async () => {
    const up = await upstream();
    const p = await proxy(up.url);
    p.holdWrites("/observations");
    const r = await fetch(`${p.url}/v1/projects/p/observations`, {
      method: "POST",
      body: "{}",
    });
    expect(r.status).toBe(503);
    expect(up.writes).toHaveLength(0);
    expect(p.heldWrites("/observations")).toEqual(["{}"]);
    p.setMode("pass");
    const ok = await fetch(`${p.url}/v1/projects/p/observations`, {
      method: "POST",
      body: "{}",
    });
    expect(ok.status).toBe(201);
  });
});

describe("knowledge E2E harness — device-flow IdP", () => {
  async function idp(): Promise<DeviceIdp> {
    const i = await startDeviceIdp({ audience: "knowledge-e2e" });
    stops.push(() => i.stop());
    return i;
  }

  const form = (o: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(o).toString(),
  });

  it("should publish a loopback discovery document", async () => {
    const i = await idp();
    const d = (await (
      await fetch(`${i.issuer}/.well-known/openid-configuration`)
    ).json()) as Record<string, string>;
    expect(d.issuer).toBe(i.issuer);
    expect(d.device_authorization_endpoint).toStartWith(i.issuer);
    expect(d.token_endpoint).toStartWith(i.issuer);
    const jwks = (await (await fetch(d.jwks_uri!)).json()) as {
      keys: unknown[];
    };
    expect(jwks.keys).toHaveLength(1);
  });

  it("should approve a device code on the first poll and refresh the same identity", async () => {
    const i = await idp();
    i.setIdentity({
      sub: "user-alice",
      tenant: "org-acme",
      roles: ["knowledge:endpoint:write"],
    });
    const dev = (await (
      await fetch(`${i.issuer}/oauth/device`, form({ client_id: "cli" }))
    ).json()) as Record<string, string>;
    expect(dev.verification_uri).toBeString();
    const tok = (await (
      await fetch(
        `${i.issuer}/oauth/token`,
        form({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: dev.device_code!,
          client_id: "cli",
        }),
      )
    ).json()) as Record<string, string>;
    const claims = decodeJwtClaims(tok.access_token!);
    expect(claims).toMatchObject({
      iss: i.issuer,
      sub: "user-alice",
      aud: "knowledge-e2e",
      "urn:zitadel:iam:user:resourceowner:id": "org-acme",
      "urn:zitadel:iam:org:project:roles": ["knowledge:endpoint:write"],
    });
    expect(decodeJwtClaims(tok.id_token!)).toMatchObject({ sub: "user-alice" });

    i.setIdentity({ sub: "user-bob", tenant: "org-acme", roles: [] });
    const refreshed = (await (
      await fetch(
        `${i.issuer}/oauth/token`,
        form({
          grant_type: "refresh_token",
          refresh_token: tok.refresh_token!,
          client_id: "cli",
        }),
      )
    ).json()) as Record<string, string>;
    expect(refreshed.access_token).not.toBe(tok.access_token);
    // A refresh keeps the identity the refresh token was issued to.
    expect(decodeJwtClaims(refreshed.access_token!)).toMatchObject({
      sub: "user-alice",
    });
    expect(i.refreshes()).toBe(1);
  });
});
