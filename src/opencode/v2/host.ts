/**
 * `EngineHost` over an OpenCode 2 plugin context.
 *
 *   • log          → `plugin.debug.log` (V2 has no `client.app.log`);
 *   • messages     → `ctx.session.context` mapped to `SessionMessage` (F9:
 *                    `type → role`, `model.id → modelID`);
 *   • sessions     → `ctx.session.list` (`time.updated`, `parentID`);
 *   • notifyModel  → `ctx.session.synthetic` (input admitted inside
 *                    `experimental.idle` continues the same execution — F7).
 *
 * Every call is feature-checked and never throws.
 * ⛔ No runtime `@opencode/*` import; nothing reaching the SQLite store.
 */

import {
  debugLog,
  errorMessage,
  type EngineHost,
  type HostSession,
  type SessionMessage,
} from "../engine/host.js";
import type { V2Ctx } from "./types.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One `ctx.session.context` entry → `SessionMessage`, or null (non-chat). */
function toSessionMessage(m: unknown): SessionMessage | null {
  if (!isRecord(m)) return null;
  if (m.type !== "user" && m.type !== "assistant") return null;
  const info: SessionMessage["info"] = { role: m.type };
  const model = m.model;
  if (isRecord(model)) {
    if (typeof model.id === "string") info.modelID = model.id;
    if (typeof model.providerID === "string")
      info.providerID = model.providerID;
  }
  if (isRecord(m.tokens))
    info.tokens = m.tokens as unknown as NonNullable<
      SessionMessage["info"]["tokens"]
    >;
  return { info };
}

function toHostSession(s: unknown): HostSession | null {
  if (!isRecord(s) || typeof s.id !== "string") return null;
  const time = isRecord(s.time) ? s.time : {};
  return {
    id: s.id,
    ...(typeof time.updated === "number" ? { updatedAt: time.updated } : {}),
    parentID: typeof s.parentID === "string" ? s.parentID : null,
  };
}

export function createV2Host(ctx: V2Ctx): EngineHost {
  return {
    log(level, message) {
      debugLog(`[${level}] ${message}`);
    },

    async sessionMessages(sessionID) {
      const context = ctx.session?.context;
      if (!context) return null;
      try {
        const raw: unknown = await context({ sessionID });
        if (!Array.isArray(raw)) return null;
        return raw
          .map(toSessionMessage)
          .filter((m): m is SessionMessage => m !== null);
      } catch (e) {
        debugLog(`v2 session.context failed: ${errorMessage(e)}`);
        return null;
      }
    },

    async listSessions() {
      const list = ctx.session?.list;
      if (!list) return null;
      try {
        const page: unknown = await list();
        const data = isRecord(page) ? page.data : page;
        if (!Array.isArray(data)) return null;
        return data
          .map(toHostSession)
          .filter((s): s is HostSession => s !== null);
      } catch (e) {
        debugLog(`v2 session.list failed: ${errorMessage(e)}`);
        return null;
      }
    },

    async notifyModel(sessionID, text) {
      const synthetic = ctx.session?.synthetic;
      if (!synthetic) return false;
      try {
        await synthetic({ sessionID, text });
        return true;
      } catch (e) {
        debugLog(`v2 session.synthetic failed: ${errorMessage(e)}`);
        return false;
      }
    },
  };
}
