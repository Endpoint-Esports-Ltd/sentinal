/**
 * Phase 7 Task 7: the operator guide (docs/knowledge-server-operations.md).
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { read, ROOT } from "./lib.js";

const DOC = "docs/knowledge-server-operations.md";
const doc = () => read(DOC);

/** The master plan's SLO operations (first column of its SLO table). */
function masterSlos(): string[] {
  const text = read("docs/plans/2026-12-18-distributed-knowledge-server.md");
  const start = text.indexOf("**SLOs (server-side");
  const rows = text.slice(start).split("\n").slice(2);
  const out: string[] = [];
  for (const row of rows) {
    if (!row.startsWith("|")) {
      if (out.length) break;
      continue;
    }
    const op = row.split("|")[1]!.trim();
    if (op && op !== "Operation" && !/^-+$/.test(op)) out.push(op);
  }
  return out;
}

describe(DOC, () => {
  it("should exist and link the Phase 4 HA notes", () => {
    expect(doc()).toContain("](../src/knowledge/server/HA.md)");
  });

  it("should have only working relative links", () => {
    for (const m of doc().matchAll(/\]\((\.\.?\/[^)#\s]+)/g)) {
      const target = join(ROOT, dirname(DOC), m[1]!);
      expect(existsSync(target) ? m[1] : `missing: ${m[1]}`).toBe(m[1]);
    }
  });

  it("should report every master-plan SLO against its unchanged target", () => {
    const slos = masterSlos();
    expect(slos.length).toBe(9);
    const section = doc().slice(doc().indexOf("## Load results"));
    for (const op of slos) expect(section).toContain(`| ${op}`);
    expect(section).toMatch(/\| (PASS|FAIL|not measured)/);
  });

  it("should label the run honestly (approval condition a)", () => {
    // Markdown may wrap anywhere: compare with whitespace collapsed.
    const section = doc()
      .slice(doc().indexOf("## Load results"))
      .replace(/\s+/g, " ");
    expect(section).toContain(
      "isolated cpusets on one host (10-vCPU Docker VM), not dedicated hardware",
    );
    // The dedicated-hardware measurement Phase 7 left open (2026-12-19):
    // its section must say so, and the single-host sections keep their label.
    expect(section).toContain("## Load results (one machine per tier");
    expect(section).toContain("separate machines on one LAN");
    expect(section).toMatch(/dedicated hardware[^.]*was open after this phase/);
    expect(section).toMatch(/search pruning/i);
  });

  it("should describe both namespace models", () => {
    expect(doc()).toContain("One server per organisation");
    expect(doc()).toContain("One namespace per organisation");
    expect(doc()).toContain("knowledge.json");
  });

  it("should cover Zitadel: roles, the tenant Action, PATs and the grants fallback", () => {
    const d = doc();
    expect(d).toContain("knowledge:<namespace>:<action>");
    expect(d).toContain('setClaim("knowledge_tenant"');
    expect(d).toContain("OIDC_SUBJECT_GRANTS_FILE");
    expect(d).toMatch(/personal access token/i);
  });

  it("should cover Google: issuer alias, audience, hd tenant, the grants gate and what is unverified", () => {
    const d = doc();
    const google = d.slice(d.indexOf("## Google (OIDC)"));
    expect(d).toContain("## Google (OIDC)");
    expect(google).toContain("OIDC_ISSUER_ALIASES=accounts.google.com");
    expect(google).toContain("OIDC_TENANT_CLAIM=hd");
    expect(google).toContain("OIDC_SUBJECT_GRANTS_FILE");
    expect(google).toMatch(/any Workspace account/i);
    expect(google).toMatch(/not been tested against Google/i);
  });

  it("should cover upgrades, backups, sizing and the grace period", () => {
    const d = doc();
    for (const s of [
      "terminationGracePeriodSeconds",
      "advisory lock",
      "barmanObjectStore",
      "pg_basebackup",
      "max_connections",
      "EMBED_THREADS",
      "WRITE_TIMEOUT_MS",
      "metrics-server",
      "PrometheusRule",
    ]) {
      expect(d).toContain(s);
    }
  });
});
