/** Loader module for Worker tests: resolves the fake transformers module. */
import { createFakeTransformers } from "./fake-transformers.js";
import type { TransformersV3Module } from "../types.js";

export async function loadTransformers(): Promise<TransformersV3Module> {
  return createFakeTransformers();
}
