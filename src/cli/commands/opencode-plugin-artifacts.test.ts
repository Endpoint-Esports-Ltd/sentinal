import { describe, it, expect, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import {
  V1_PLUGIN_FILE,
  V2_PLUGIN_DIR,
  readBakedVersion,
  removeV2PluginDir,
  writeOpenCodePluginArtifacts,
} from "./opencode-plugin-artifacts.js";

const BUNDLE = (v: string) =>
  `const x = 1;\nfunction getSentinalVersion() {\n  if (true) {\n    return "${v}";\n  }\n  return "0.0.0";\n}\n`;

const ASSETS = {
  v1: BUNDLE("1.2.3"),
  v2Index: BUNDLE("1.2.3"),
  v2PackageJson: '{"name":"sentinal","type":"module"}\n',
};

let dirs: string[] = [];
function tmp(): string {
  const d = makeTmpDir("sentinal-oc-artifacts-");
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("readBakedVersion", () => {
  it("reads the unminified bake", () => {
    expect(readBakedVersion(BUNDLE("9.8.7"))).toBe("9.8.7");
  });
  it("reads a minified bake", () => {
    expect(
      readBakedVersion('function getSentinalVersion2(){if(!0)return"1.0.0"}'),
    ).toBe("1.0.0");
  });
  it("returns null without a bake", () => {
    expect(readBakedVersion("export default {}")).toBeNull();
  });
});

describe("writeOpenCodePluginArtifacts", () => {
  it("writes the V1 .mjs and the V2 directory", () => {
    const plugins = join(tmp(), "plugins");
    const written = writeOpenCodePluginArtifacts(plugins, ASSETS);
    expect(readFileSync(join(plugins, V1_PLUGIN_FILE), "utf-8")).toBe(
      ASSETS.v1,
    );
    expect(
      readFileSync(join(plugins, V2_PLUGIN_DIR, "index.js"), "utf-8"),
    ).toBe(ASSETS.v2Index);
    expect(
      JSON.parse(
        readFileSync(join(plugins, V2_PLUGIN_DIR, "package.json"), "utf-8"),
      ),
    ).toEqual({ name: "sentinal", type: "module" });
    expect(written).toEqual([
      "plugins/sentinal.mjs",
      "plugins/sentinal/index.js",
      "plugins/sentinal/package.json",
    ]);
  });

  it("writes only the V2 directory when v1 is omitted (npm mode)", () => {
    const plugins = join(tmp(), "plugins");
    writeOpenCodePluginArtifacts(plugins, { ...ASSETS, v1: undefined });
    expect(existsSync(join(plugins, V1_PLUGIN_FILE))).toBe(false);
    expect(existsSync(join(plugins, V2_PLUGIN_DIR, "index.js"))).toBe(true);
  });
});

describe("removeV2PluginDir", () => {
  it("removes a directory holding only Sentinal's files", () => {
    const plugins = join(tmp(), "plugins");
    writeOpenCodePluginArtifacts(plugins, ASSETS);
    expect(removeV2PluginDir(plugins).status).toBe("removed");
    expect(existsSync(join(plugins, V2_PLUGIN_DIR))).toBe(false);
    // V1 artifact is not this helper's job
    expect(existsSync(join(plugins, V1_PLUGIN_FILE))).toBe(true);
  });

  it("reports absent when there is no directory", () => {
    expect(removeV2PluginDir(join(tmp(), "plugins")).status).toBe("absent");
  });

  it("refuses a directory with unexpected files", () => {
    const plugins = join(tmp(), "plugins");
    writeOpenCodePluginArtifacts(plugins, ASSETS);
    writeFileSync(join(plugins, V2_PLUGIN_DIR, "user.js"), "x");
    mkdirSync(join(plugins, V2_PLUGIN_DIR, "node_modules"));
    const res = removeV2PluginDir(plugins);
    expect(res.status).toBe("refused");
    expect(res.unexpected.sort()).toEqual(["node_modules", "user.js"]);
    expect(existsSync(join(plugins, V2_PLUGIN_DIR, "index.js"))).toBe(true);
  });

  it("refuses when plugins/sentinal is a file, not a directory", () => {
    const plugins = join(tmp(), "plugins");
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, V2_PLUGIN_DIR), "not a dir");
    expect(removeV2PluginDir(plugins).status).toBe("refused");
    expect(existsSync(join(plugins, V2_PLUGIN_DIR))).toBe(true);
  });
});
