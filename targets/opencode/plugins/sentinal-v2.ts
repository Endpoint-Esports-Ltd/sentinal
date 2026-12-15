/**
 * Sentinal Plugin for OpenCode 2 (native V2 plugin API) — thin entry.
 *
 * OpenCode 2 runs `setup` once per LOCATION (F2/F4); one instance serves
 * every session there. All behaviour lives in the host-neutral engine
 * (`src/opencode/engine/`); `src/opencode/v2/register.ts` maps V2 hooks,
 * transforms and events onto it (see that file for the mapping).
 *
 * ⛔ Export ONLY `default` (the `{id, setup}` object): V1 invokes every
 * function export of a plugin module as a factory. `Plugin.define` is the
 * identity function, so no runtime `@opencode/*` import is needed — types only.
 * ⛔ Roots come from `ctx.location.directory`, never `process.cwd()` (F2: that
 * is the server's launch directory).
 * ⛔ `setup` never throws: a failure is logged and a no-op cleanup returned.
 */

import { createSentinalEngine } from "../../../src/opencode/engine/engine.js";
import { debugLog, errorMessage } from "../../../src/opencode/engine/host.js";
import { createV2Host } from "../../../src/opencode/v2/host.js";
import { registerSentinal } from "../../../src/opencode/v2/register.js";
import type {
  V2Cleanup,
  V2Context,
  V2Plugin,
} from "../../../src/opencode/v2/types.js";

const noop: V2Cleanup = () => {};

export default {
  id: "sentinal",
  async setup(ctx: V2Context): Promise<V2Cleanup> {
    try {
      const directory = ctx.location.directory;
      const engine = createSentinalEngine({
        directory,
        worktree: directory,
        host: createV2Host(ctx),
        sessionMode: "v2-real",
      });
      await engine.init();
      return await registerSentinal(ctx, engine);
    } catch (e) {
      debugLog(`v2 setup failed: ${errorMessage(e)}`);
      return noop;
    }
  },
} satisfies V2Plugin;
