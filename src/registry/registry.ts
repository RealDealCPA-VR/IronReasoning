import { createHash } from "node:crypto";
import { canonicalJson, canonicalSnapshot } from "../shared/canonical-json.js";

// Re-exported for callers that previously imported them from the registry.
export { assertCanonicalJson, CanonicalJsonError } from "../shared/canonical-json.js";

/** Immutable, versioned, content-hash store for reasoning artifacts. */
export interface RegistryEntry<T> {
  readonly id: string;
  readonly version: number;
  readonly contentHash: string;
  readonly artifact: T;
}

export class RegistryConflictError extends Error {
  constructor(id: string, expected: number, actual: number) {
    super(`registry conflict for ${id}: expected version ${expected}, got ${actual}`);
    this.name = "RegistryConflictError";
  }
}

/**
 * Full-value registry content hash: sha256 over the strict canonical JSON
 * of the ENTIRE value, key-sorted recursively. This is a deterministic
 * content identity for whatever was registered — it is NOT the artifact
 * convention (`src/artifacts/hashes.ts`), which excludes the artifact's
 * top-level `contentHash` field. In particular, a value that itself has a
 * top-level `contentHash` key hashes that key as ordinary content, so two
 * values differing only in an embedded `contentHash` produce different
 * registry hashes. Do not compare a registry hash against a `contentHash`
 * field persisted on an artifact.
 */
export function contentHash(artifact: unknown): string {
  const canonical = canonicalJson(artifact);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/**
 * Deep freeze of an already validated, registry-owned snapshot: every
 * nested container is frozen so stored content cannot be reinterpreted
 * after registration (accidentally or otherwise). The walk reads own data
 * descriptors, never properties, so it cannot invoke a getter.
 */
function deepFreezeSnapshot<T>(value: T): T {
  const freeze = (v: unknown): void => {
    if (v && typeof v === "object" && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const name of Object.getOwnPropertyNames(v)) {
        freeze(Object.getOwnPropertyDescriptor(v, name)!.value);
      }
    }
  };
  freeze(value);
  return value;
}

export class Registry<T> {
  private readonly store = new Map<string, Map<number, RegistryEntry<T>>>();

  register(id: string, artifact: T): RegistryEntry<T> {
    // One descriptor-derived canonical snapshot of the caller's value:
    // validation rejects accessors, proxies, hostile prototypes and the rest
    // of the canonical contract without ever reading a property off the
    // original, and the snapshot is an independent null-prototype copy (no
    // structuredClone of caller-owned data, no aliasing). The SAME snapshot
    // is hashed and stored, so the hash always describes the stored bytes.
    const snapshot = canonicalSnapshot(artifact) as T;
    const versions = this.store.get(id);
    const version = versions ? versions.size + 1 : 1;
    // The hash is the FULL value (see contentHash above): an embedded
    // top-level `contentHash` key is hashed as ordinary content, never
    // excluded. It is computed over the snapshot, whose canonical JSON is
    // byte-identical to the caller's validated value.
    const hash = contentHash(snapshot);
    const stored = deepFreezeSnapshot(snapshot);
    const entry: RegistryEntry<T> = {
      id,
      version,
      contentHash: hash,
      artifact: stored,
    };
    Object.freeze(entry);
    Object.freeze(entry.artifact);
    if (!versions) this.store.set(id, new Map());
    this.store.get(id)!.set(version, entry);
    return entry;
  }

  get(id: string, version?: number): RegistryEntry<T> | undefined {
    const versions = this.store.get(id);
    if (!versions) return undefined;
    if (version === undefined) return versions.get(versions.size);
    return versions.get(version);
  }

  /** Rejects stale writes (conflict detection on expected version). */
  replace(id: string, expectedVersion: number, artifact: T): RegistryEntry<T> {
    const versions = this.store.get(id);
    const latest = versions?.size ?? 0;
    if (expectedVersion !== latest) throw new RegistryConflictError(id, expectedVersion, latest);
    return this.register(id, artifact);
  }

  list(): readonly RegistryEntry<T>[] {
    return Object.freeze([...this.store.values()].flatMap((v) => [...v.values()]));
  }
}
