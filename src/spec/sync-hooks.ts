/**
 * Spec change listeners (Phase 6): `syncPlanCanonical` — the single write
 * point for `specs` — announces every successful plan sync here, and the
 * knowledge client (registered by its `start()`) pushes the spec to the
 * project's knowledge server. Process-local; emitting never throws.
 */

export interface SpecSyncedEvent {
  /** Canonical project key. */
  projectPath: string;
  slug: string;
  /** Stored `specs.id`. */
  key: string;
}

type Listener = (e: SpecSyncedEvent) => void;

const listeners = new Set<Listener>();

export function onSpecSynced(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function emitSpecSynced(e: SpecSyncedEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(e);
    } catch {
      /* a listener must never break a plan sync */
    }
  }
}
