import { describe, expect, it } from "vitest";
import { contentHash } from "../src/registry/registry.js";
import {
  artifactContentHash,
  assertStrictCanonicalJson,
  CanonicalJsonError,
  verifyArtifactContentHash,
} from "../src/artifacts/hashes.js";

describe("strict canonical JSON artifact hashing", () => {
  it("hashes identically regardless of key order", () => {
    expect(artifactContentHash({ a: 1, b: { x: 1, y: 2 } })).toBe(
      artifactContentHash({ b: { y: 2, x: 1 }, a: 1 }),
    );
  });

  it("excludes the top-level contentHash field", () => {
    const withHash = { id: "x", contentHash: "sha256:" + "0".repeat(64) };
    expect(artifactContentHash(withHash)).toBe(artifactContentHash({ id: "x" }));
  });

  it("rejects nested undefined values", () => {
    expect(() => artifactContentHash({ a: { b: undefined } })).toThrow(CanonicalJsonError);
  });

  it("rejects sparse arrays", () => {
    const sparse: unknown[] = new Array(2);
    sparse[0] = 1;
    expect(() => artifactContentHash({ a: sparse })).toThrow(CanonicalJsonError);
    expect(() => assertStrictCanonicalJson({ a: sparse }, "$")).toThrow(/sparse array hole/);
  });

  it("rejects non-finite numbers", () => {
    expect(() => artifactContentHash({ a: Number.NaN })).toThrow(CanonicalJsonError);
    expect(() => artifactContentHash({ a: Number.POSITIVE_INFINITY })).toThrow(CanonicalJsonError);
  });

  it("rejects bigint values", () => {
    expect(() => artifactContentHash({ a: BigInt(1) })).toThrow(CanonicalJsonError);
  });

  it("rejects symbol values", () => {
    expect(() => artifactContentHash({ a: Symbol("s") })).toThrow(CanonicalJsonError);
  });

  it("rejects function values", () => {
    expect(() => artifactContentHash({ a: () => 1 })).toThrow(CanonicalJsonError);
  });

  it("rejects symbol-keyed properties", () => {
    const o: Record<PropertyKey, unknown> = { a: 1 };
    o[Symbol("k")] = 2;
    expect(() => artifactContentHash(o)).toThrow(CanonicalJsonError);
  });

  it("rejects non-plain prototypes", () => {
    expect(() => artifactContentHash({ a: new Date(0) })).toThrow(CanonicalJsonError);
    expect(() => artifactContentHash({ a: new Map() })).toThrow(CanonicalJsonError);
  });

  it("rejects non-enumerable own properties", () => {
    const o: Record<string, unknown> = { a: 1 };
    Object.defineProperty(o, "hidden", { value: 2, enumerable: false, configurable: true });
    expect(() => artifactContentHash(o)).toThrow(CanonicalJsonError);
  });

  it("rejects unsupported own properties on arrays", () => {
    const arr: unknown[] = [1, 2];
    (arr as unknown as Record<string, unknown>)["extra"] = 3;
    expect(() => artifactContentHash({ a: arr })).toThrow(CanonicalJsonError);
  });

  it("accepts null-prototype plain objects", () => {
    const o = Object.create(null) as Record<string, unknown>;
    o["a"] = 1;
    expect(artifactContentHash(o)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("verifyArtifactContentHash reports mismatches without throwing on well-formed content", () => {
    const v = verifyArtifactContentHash({
      id: "x",
      contentHash: "sha256:" + "0".repeat(64),
    });
    expect(v.ok).toBe(false);
  });

  it("verifyArtifactContentHash throws CanonicalJsonError on non-canonical content", () => {
    expect(() =>
      verifyArtifactContentHash({ a: BigInt(1), contentHash: "sha256:" + "0".repeat(64) }),
    ).toThrow(CanonicalJsonError);
  });

  it("the artifact convention is distinct from the registry's full-value hash", () => {
    // Same canonicalization, different hash domain: the artifact convention
    // excludes the top-level contentHash; the registry hashes it as content.
    const artifact = { id: "x", contentHash: "sha256:" + "0".repeat(64) };
    expect(artifactContentHash(artifact)).toBe(artifactContentHash({ id: "x" }));
    expect(contentHash(artifact)).not.toBe(artifactContentHash(artifact));
  });

  it("validates before reading contentHash: getters never execute", () => {
    let contentHashReads = 0;
    const withGetter: Record<string, unknown> = { id: "x" };
    Object.defineProperty(withGetter, "contentHash", {
      get: () => {
        contentHashReads++;
        return "sha256:" + "0".repeat(64);
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => artifactContentHash(withGetter)).toThrow(CanonicalJsonError);
    expect(() => verifyArtifactContentHash(withGetter)).toThrow(CanonicalJsonError);
    expect(contentHashReads).toBe(0);

    let nestedReads = 0;
    const inner: Record<string, unknown> = {};
    Object.defineProperty(inner, "v", {
      get: () => {
        nestedReads++;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    const nested = { a: inner, contentHash: "sha256:" + "0".repeat(64) };
    expect(() => verifyArtifactContentHash(nested)).toThrow(/accessor/);
    expect(nestedReads).toBe(0);
  });

  it("rejects Proxy artifacts before any trap can observe the hash", () => {
    let traps = 0;
    const p = new Proxy(
      { id: "x", contentHash: "sha256:" + "0".repeat(64) },
      {
        get: (t, k, r) => {
          traps++;
          return Reflect.get(t, k, r);
        },
        getOwnPropertyDescriptor: (t, k) => {
          traps++;
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
        ownKeys: (t) => {
          traps++;
          return Reflect.ownKeys(t);
        },
      },
    );
    expect(() => artifactContentHash(p)).toThrow(/proxy/);
    expect(() => verifyArtifactContentHash(p)).toThrow(/proxy/);
    expect(traps).toBe(0);
  });

  it("treats toJSON as ordinary content, never a serialization hook", () => {
    expect(artifactContentHash({ toJSON: 42, a: 1 })).toBe(
      artifactContentHash({ a: 1, toJSON: 42 }),
    );
    expect(() => artifactContentHash({ toJSON: () => "x" })).toThrow(CanonicalJsonError);
  });
});
