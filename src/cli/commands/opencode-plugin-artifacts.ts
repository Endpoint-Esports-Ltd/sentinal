/**
 * The two OpenCode plugin artifacts (OpenCode 2 support, Task 8).
 *
 *   plugins/sentinal.mjs                 — V1 bundle, loaded by OpenCode 1 via
 *                                          the `plugin` config entry (`.mjs` is
 *                                          never auto-discovered — install-shared.ts:44)
 *   plugins/sentinal/{index.js,package.json} — V2 bundle, auto-discovered by
 *                                          OpenCode 2 as a plugin directory;
 *                                          invisible to V1's `plugins/*.{ts,js}` glob
 *
 * Shared by the installer, the uninstaller and `sentinal doctor`. Pure fs —
 * the embedded bundles are passed in, so tests never load embedded-assets.
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mkdirp } from "../../utils/shell.js";

export const V1_PLUGIN_FILE = "sentinal.mjs";
export const V2_PLUGIN_DIR = "sentinal";
export const V2_INDEX_FILE = "index.js";
export const V2_PACKAGE_JSON_FILE = "package.json";
/** The only entries Sentinal writes into `plugins/sentinal/`. */
export const V2_PLUGIN_FILES = [V2_INDEX_FILE, V2_PACKAGE_JSON_FILE] as const;

/**
 * Ported from `scripts/build-opencode.mjs` (`BAKED_RE`) — keep in sync. Matches
 * the bake in both unminified (`if (true) { return "x"`) and minified
 * (`if(!0)return"x"`) bundles.
 */
const BAKED_RE =
  /function getSentinalVersion\d*\(\)\s*\{\s*(?:if\s*\(\s*(?:true|!0)\s*\)\s*\{?\s*)?return\s*"([^"]*)"/;

/** The version baked into a plugin bundle, or null if none. */
export function readBakedVersion(text: string): string | null {
  return BAKED_RE.exec(text)?.[1] ?? null;
}

export interface PluginAssets {
  /** V1 bundle; omitted in npm mode (V1 loads the npm package there). */
  v1?: string;
  v2Index: string;
  v2PackageJson: string;
}

/**
 * Write the plugin artifacts under `pluginsDir`. Returns the written paths
 * relative to the OpenCode config dir, for the install summary.
 */
export function writeOpenCodePluginArtifacts(
  pluginsDir: string,
  assets: PluginAssets,
): string[] {
  const written: string[] = [];
  mkdirp(pluginsDir);
  if (assets.v1 !== undefined) {
    writeFileSync(join(pluginsDir, V1_PLUGIN_FILE), assets.v1);
    written.push(`plugins/${V1_PLUGIN_FILE}`);
  }
  const v2Dir = join(pluginsDir, V2_PLUGIN_DIR);
  mkdirp(v2Dir);
  writeFileSync(join(v2Dir, V2_INDEX_FILE), assets.v2Index);
  writeFileSync(join(v2Dir, V2_PACKAGE_JSON_FILE), assets.v2PackageJson);
  written.push(
    `plugins/${V2_PLUGIN_DIR}/${V2_INDEX_FILE}`,
    `plugins/${V2_PLUGIN_DIR}/${V2_PACKAGE_JSON_FILE}`,
  );
  return written;
}

export interface RemoveV2Result {
  status: "removed" | "absent" | "refused";
  /** Entries that made the removal refuse (never deleted). */
  unexpected: string[];
}

/**
 * Remove `plugins/sentinal/` — only when it holds nothing but Sentinal's own
 * files. Anything else (a user file, `node_modules`, a non-directory) refuses
 * and leaves the path untouched.
 */
export function removeV2PluginDir(pluginsDir: string): RemoveV2Result {
  const dir = join(pluginsDir, V2_PLUGIN_DIR);
  if (!existsSync(dir)) return { status: "absent", unexpected: [] };
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    return { status: "refused", unexpected: [V2_PLUGIN_DIR] };
  }
  const allowed = new Set<string>(V2_PLUGIN_FILES);
  const entries = readdirSync(dir, { withFileTypes: true });
  const unexpected = entries
    .filter((e) => !allowed.has(e.name) || !e.isFile())
    .map((e) => e.name);
  if (unexpected.length > 0) return { status: "refused", unexpected };
  rmSync(dir, { recursive: true, force: true });
  return { status: "removed", unexpected: [] };
}
