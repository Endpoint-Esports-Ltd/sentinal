/**
 * Redaction for text the server logs or returns: `redactSecrets` (bearer,
 * basic, `skt_` tokens, JWTs) plus credentials in URLs — a database driver
 * error can carry the connection URL.
 */
import { redactSecrets } from "../auth/index.js";

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

export function redactErrorText(text: string): string {
  return redactSecrets(text).replace(URL_USERINFO, "$1[REDACTED]@");
}

/** The redacted message of an error (or any thrown value). */
export function errorText(e: unknown): string {
  return redactErrorText(e instanceof Error ? e.message : String(e));
}
