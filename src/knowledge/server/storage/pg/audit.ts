/**
 * The one audit-log writer (Phase 4): every admin mutation appends its row
 * inside the caller's scoped transaction, with the subject as the actor.
 * `audit_log` is INSERT/SELECT-only for the app role (append-only).
 */
import type { Scope } from "../types.js";
import type { Tx } from "./tx.js";

export async function writeAudit(
  tx: Tx,
  scope: Scope,
  action: string,
  namespace: string | null,
  target: Record<string, unknown> = {},
): Promise<void> {
  await tx`INSERT INTO audit_log (tenant_id, actor, action, namespace, target)
    VALUES (${scope.tenantId}, ${scope.subject}, ${action}, ${namespace}, ${JSON.stringify(target)}::jsonb)`;
}
