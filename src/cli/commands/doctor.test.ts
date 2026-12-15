import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { runDoctor, type DoctorDeps } from "./doctor.js";

const CONFIG = "/cfg/opencode";
const V1 = join(CONFIG, "plugins", "sentinal.mjs");
const V2 = join(CONFIG, "plugins", "sentinal", "index.js");

const bundle = (v: string) =>
  `function getSentinalVersion() {\n  if (true) {\n    return "${v}";\n  }\n}\n`;

function deps(
  opts: {
    opencode?: string | null;
    files?: Record<string, string>;
    sidecar?: string | null;
    binary?: string;
  } = {},
): DoctorDeps {
  const files = opts.files ?? {};
  return {
    binaryVersion: opts.binary ?? "1.48.0",
    configDir: CONFIG,
    run: () => {
      if (opts.opencode === null) throw new Error("ENOENT");
      return {
        ok: true,
        stdout: opts.opencode ?? "2.5.1",
        stderr: "",
        exitCode: 0,
      };
    },
    readFile: (p) => files[p] ?? null,
    sidecarVersion: async () => opts.sidecar ?? null,
  };
}

describe("runDoctor", () => {
  it("reports both artifacts with their baked versions and exits 0 when matching (V2)", async () => {
    const r = await runDoctor(
      deps({
        files: { [V1]: bundle("1.48.0"), [V2]: bundle("1.48.0") },
        sidecar: "1.48.0",
      }),
    );
    const text = r.lines.join("\n");
    expect(text).toContain("sentinal 1.48.0");
    expect(text).toContain("OpenCode 2.5.1 (major 2)");
    expect(text).toMatch(/plugins\/sentinal\.mjs.*installed.*1\.48\.0/);
    expect(text).toMatch(/plugins\/sentinal\/index\.js.*installed.*1\.48\.0/);
    expect(text).toContain("Sidecar: 1.48.0");
    expect(text).toContain("OpenCode 2 loads plugins/sentinal/index.js");
    expect(r.exitCode).toBe(0);
  });

  it("exits 1 when the V2 artifact is missing on a V2 machine", async () => {
    const r = await runDoctor(deps({ files: { [V1]: bundle("1.48.0") } }));
    expect(r.lines.join("\n")).toMatch(/plugins\/sentinal\/index\.js.*missing/);
    expect(r.exitCode).toBe(1);
  });

  it("exits 1 when the loaded artifact's baked version differs from the binary", async () => {
    const r = await runDoctor(
      deps({ files: { [V1]: bundle("1.48.0"), [V2]: bundle("1.47.0") } }),
    );
    expect(r.lines.join("\n")).toContain("1.47.0");
    expect(r.exitCode).toBe(1);
  });

  it("a V1 machine only needs the V1 artifact", async () => {
    const r = await runDoctor(
      deps({ opencode: "1.19.6", files: { [V1]: bundle("1.48.0") } }),
    );
    const text = r.lines.join("\n");
    expect(text).toContain("OpenCode 1.19.6 (major 1)");
    expect(text).toContain("OpenCode 1 loads plugins/sentinal.mjs");
    expect(r.exitCode).toBe(0);
  });

  it("reports OpenCode not installed and a sidecar that is not running without failing", async () => {
    const r = await runDoctor(deps({ opencode: null }));
    const text = r.lines.join("\n");
    expect(text).toContain("OpenCode: not installed");
    expect(text).toContain("Sidecar: not running");
    expect(r.exitCode).toBe(0);
  });

  it("treats a sidecar probe that throws as not running", async () => {
    const d = deps({
      files: { [V1]: bundle("1.48.0"), [V2]: bundle("1.48.0") },
    });
    d.sidecarVersion = async () => {
      throw new Error("boom");
    };
    const r = await runDoctor(d);
    expect(r.lines.join("\n")).toContain("Sidecar: not running");
    expect(r.exitCode).toBe(0);
  });

  it("flags an artifact without a baked version", async () => {
    const r = await runDoctor(
      deps({ files: { [V1]: bundle("1.48.0"), [V2]: "export default {}" } }),
    );
    expect(r.lines.join("\n")).toMatch(/index\.js.*no baked version/);
    expect(r.exitCode).toBe(1);
  });
});
