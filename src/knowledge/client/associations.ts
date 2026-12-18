/**
 * D10 association cache: projectId → (server, namespace), persisted in
 * `$SENTINAL_HOME/knowledge-associations.json` (mode 0600, atomic rename)
 * with a TTL, so an ephemeral job resolves each project once.
 *
 * Never throws: a corrupt or unwritable file behaves as an empty cache.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export interface Association {
  server: string;
  namespace: string | null;
  at: number;
}

export interface AssociationCacheOptions {
  path: string;
  ttlMs: number;
  now?: () => number;
}

export class AssociationCache {
  private readonly now: () => number;

  constructor(private readonly opts: AssociationCacheOptions) {
    this.now = opts.now ?? Date.now;
  }

  private read(): Record<string, Association> {
    try {
      const v = JSON.parse(readFileSync(this.opts.path, "utf-8")) as unknown;
      return typeof v === "object" && v !== null
        ? (v as Record<string, Association>)
        : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, Association>): void {
    try {
      mkdirSync(dirname(this.opts.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.opts.path);
    } catch {
      /* best-effort: the in-process memo still holds the association */
    }
  }

  get(projectId: string): Association | null {
    const a = this.read()[projectId];
    if (
      !a ||
      typeof a.server !== "string" ||
      typeof a.at !== "number" ||
      this.now() - a.at > this.opts.ttlMs
    ) {
      return null;
    }
    return { server: a.server, namespace: a.namespace ?? null, at: a.at };
  }

  set(
    projectId: string,
    a: { server: string; namespace: string | null },
  ): void {
    const all = this.read();
    all[projectId] = { ...a, at: this.now() };
    this.write(all);
  }

  delete(projectId: string): void {
    const all = this.read();
    if (!(projectId in all)) return;
    delete all[projectId];
    this.write(all);
  }
}
