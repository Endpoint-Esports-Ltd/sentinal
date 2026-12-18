/**
 * The spike's approximation of the pre-Phase-10 search (the ".738 today"
 * number) — see `local-legacy.ts`, `variant: "spike"`.
 */

import type { RetrievalAdapter } from "../types.js";
import { createLegacyAdapter } from "./local-legacy.js";

export const createAdapter = (): RetrievalAdapter =>
  createLegacyAdapter({ variant: "spike" });
