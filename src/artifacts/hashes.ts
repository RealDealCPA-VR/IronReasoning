/**
 * Content hashes for persisted artifacts.
 *
 * Artifact convention (distinct from the registry's hash): the hash of a
 * persisted graph/unit artifact is sha256 over the canonical JSON of the
 * artifact with its top-level `contentHash` field removed, keys sorted
 * recursively. This is the hash stamped on library artifacts by
 * `scripts/restamp-artifact-hashes.mjs` and enforced by
 * `verifyArtifactContentHash` / the strict semantic-validator check.
 *
 * This is NOT the same hash as the registry's. `src/registry/registry.ts`
 * uses the same strict canonicalization (same validator, same key-sorted
 * serializer) but hashes the artifact's FULL value: any top-level
 * `contentHash` key present in the value is hashed as ordinary content, so
 * two values differing only in an embedded `contentHash` get different
 * registry hashes. The registry hash is a full-value content identity, not
 * an artifact-convention stamp, and must not be compared against
 * `contentHash` fields persisted on artifacts.
 */

import { createHash } from "node:crypto";
import { canonicalSnapshot, keySortedJson } from "../shared/canonical-json.js";

export {
  assertCanonicalJson as assertStrictCanonicalJson,
  CanonicalJsonError,
  canonicalJson,
} from "../shared/canonical-json.js";

/**
 * The artifact-convention hash: canonical JSON of everything but the
 * artifact's own top-level `contentHash` field. Only that field is
 * excluded; a `contentHash` nested deeper in the artifact is ordinary
 * content and is hashed.
 *
 * The artifact is validated and copied into a descriptor-derived snapshot
 * BEFORE anything is read off it, and the hash is computed over that
 * snapshot: the original object is never read through property access, so a
 * hostile getter or Proxy can neither execute nor observe the hash.
 */
export function artifactContentHash(
  artifact: object,
  options?: { readonly allowFrozen?: boolean },
): string {
  return hashWithoutContentHash(canonicalSnapshot(artifact, options) as Record<string, unknown>);
}

/** `snapshot` must be this module's own validated descriptor copy. */
function hashWithoutContentHash(snapshot: Record<string, unknown>): string {
  // Spread of our own null-prototype validated copy (never the caller's
  // original), so no getter exists to run and no property can be missed.
  const rest: Record<string, unknown> = { ...snapshot };
  delete rest["contentHash"];
  return `sha256:${createHash("sha256").update(keySortedJson(rest)).digest("hex")}`;
}

export type ContentHashVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly expected: string; readonly actual: string };

/**
 * Verifies that an artifact's contentHash equals the hash of its content
 * under the convention above. Format-only validation lives in the semantic
 * validator; this is the strict check, opt-in so that artifacts stamped by
 * older conventions are not spuriously rejected. The artifact is validated
 * and snapshotted first; `contentHash` is then read off the validated
 * snapshot (its own data descriptor), never off the original, so a getter
 * cannot execute. Throws CanonicalJsonError (a TypeError) when the content
 * cannot be canonicalized at all; callers that must not throw should catch
 * it and report an issue instead.
 */
export function verifyArtifactContentHash(
  artifact: object,
  options?: { readonly allowFrozen?: boolean },
): ContentHashVerification {
  const snapshot = canonicalSnapshot(artifact, options) as Record<string, unknown>;
  const actual = Object.getOwnPropertyDescriptor(snapshot, "contentHash")?.value;
  if (typeof actual !== "string") {
    return { ok: false, expected: "<string contentHash>", actual: String(actual) };
  }
  const expected = hashWithoutContentHash(snapshot);
  return actual === expected ? { ok: true } : { ok: false, expected, actual };
}
