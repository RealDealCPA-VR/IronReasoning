import { describe, expect, it } from "vitest";
import { artifactContentHash } from "../src/artifacts/hashes.js";
import {
  CanonicalJsonError,
  Registry,
  RegistryConflictError,
  contentHash,
} from "../src/registry/registry.js";

describe("registry", () => {
  it("stores artifacts immutably", () => {
    const reg = new Registry<Record<string, unknown>>();
    const entry = reg.register("unit-a", { body: "v1" });
    expect(() => {
      (entry.artifact as Record<string, unknown>)["body"] = "tampered";
    }).toThrow();
    expect(reg.get("unit-a")?.artifact).toEqual({ body: "v1" });
  });

  it("assigns sequential versions per id", () => {
    const reg = new Registry<string>();
    const a1 = reg.register("alpha", "one");
    const a2 = reg.register("alpha", "two");
    const b1 = reg.register("beta", "one");
    expect(a1.version).toBe(1);
    expect(a2.version).toBe(2);
    expect(b1.version).toBe(1);
    expect(reg.get("alpha")?.version).toBe(2);
    expect(reg.get("alpha", 1)?.artifact).toBe("one");
    expect(reg.get("ghost")).toBeUndefined();
  });

  it("rejects a stale write with a version conflict", () => {
    const reg = new Registry<string>();
    reg.register("alpha", "one");
    reg.register("alpha", "two");
    expect(() => reg.replace("alpha", 1, "three")).toThrow(RegistryConflictError);
    expect(() => reg.replace("alpha", 2, "three")).not.toThrow();
    expect(reg.get("alpha")?.artifact).toBe("three");
  });

  it("rejects replace on an unknown id when the expected version is not 0", () => {
    const reg = new Registry<string>();
    expect(() => reg.replace("ghost", 1, "x")).toThrow(RegistryConflictError);
  });

  it("content-hashes artifacts so identical content yields equal hashes", () => {
    expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ a: 1, b: 2 }));
    expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ b: 2, a: 1 }));
    expect(contentHash({ a: 1, b: 2 })).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contentHash({ a: 1 })).not.toBe(contentHash({ a: 2 }));
  });

  it("deep-freezes nested artifacts and stores defensive clones", () => {
    const reg = new Registry<{ nested: { value: number } }>();
    const artifact = { nested: { value: 1 } };
    const entry = reg.register("deep", artifact);
    // Caller mutation after registration must not leak into the store.
    artifact.nested.value = 99;
    expect(entry.artifact.nested.value).toBe(1);
    expect(() => {
      (entry.artifact.nested as { value: number }).value = 5;
    }).toThrow();
  });

  it("rejects values that are not canonical JSON compatible", () => {
    const reg = new Registry<unknown>();
    const rejects = (artifact: unknown): void => {
      expect(() => reg.register(`bad-${String(reg.list().length)}`, artifact)).toThrow(
        CanonicalJsonError,
      );
    };
    rejects(undefined);
    rejects({ nested: { deeper: undefined } });
    rejects({ arr: [1, undefined, 2] });
    rejects({ when: new Date(0) });
    rejects({ map: new Map([["a", 1]]) });
    rejects({ set: new Set([1]) });
    rejects({ fn: () => 1 });
    rejects(42n);
    rejects({ big: 1n });
    rejects(Symbol("s"));
    rejects({ [Symbol("s")]: 1 });
    rejects(NaN);
    rejects(Infinity);
    rejects({ finite: { nope: NaN } });
    class Thing {
      value = 1;
    }
    rejects({ wrapped: new Thing() });
  });

  it("accepts plain canonical values and hashes nested objects in stable key order", () => {
    const reg = new Registry<unknown>();
    expect(() => reg.register("ok-null", null)).not.toThrow();
    expect(() =>
      reg.register("ok-mixed", { a: "s", b: true, c: 0.5, d: [1, [2, 3]] }),
    ).not.toThrow();
    expect(() =>
      reg.register("ok-null-proto", Object.assign(Object.create(null), { a: 1 })),
    ).not.toThrow();
    expect(contentHash({ outer: { b: 2, a: 1 }, z: [3] })).toBe(
      contentHash({ z: [3], outer: { a: 1, b: 2 } }),
    );
  });

  it("hashes an embedded top-level contentHash as ordinary content (full-value semantics)", () => {
    const hashA = "sha256:" + "a".repeat(64);
    const hashB = "sha256:" + "b".repeat(64);
    // Differ ONLY in the embedded contentHash key: the registry must hash
    // the full value, so these are distinct identities. (The artifact
    // convention in src/artifacts/hashes.ts would treat them as equal.)
    expect(contentHash({ id: "x", contentHash: hashA })).not.toBe(
      contentHash({ id: "x", contentHash: hashB }),
    );
    // Removing the embedded key also changes the full-value identity.
    expect(contentHash({ id: "x", contentHash: hashA })).not.toBe(contentHash({ id: "x" }));
    // And the embedded value participates in the hash: different embedded
    // content, different hash (deterministic per full value).
    expect(contentHash({ contentHash: hashA })).not.toBe(contentHash({ contentHash: hashB }));
  });

  it("registry entry hashes are full-value hashes, never artifact-convention hashes", () => {
    const reg = new Registry<{ id: string; contentHash?: string }>();
    const artifact = { id: "x", contentHash: "sha256:" + "0".repeat(64) };
    const entry = reg.register("stamped", artifact);
    expect(entry.contentHash).toBe(contentHash(artifact));
    // If it were the artifact convention the two would coincide; they must
    // not, because the registry hashes the embedded contentHash too.
    expect(entry.contentHash).not.toBe(artifactContentHash(artifact));
    // Re-registering the same full value is deterministic.
    expect(reg.register("stamped-2", { ...artifact }).contentHash).toBe(entry.contentHash);
  });

  it("keeps versions and conflict behavior intact when artifacts differ only by embedded contentHash", () => {
    const reg = new Registry<{ id: string; contentHash: string }>();
    const v1 = reg.register("doc", { id: "doc", contentHash: "sha256:" + "a".repeat(64) });
    // Same id, different embedded contentHash: a new version, not a silent
    // overwrite or collision.
    const v2 = reg.register("doc", { id: "doc", contentHash: "sha256:" + "b".repeat(64) });
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    expect(v1.contentHash).not.toBe(v2.contentHash);
    expect(reg.get("doc")?.contentHash).toBe(v2.contentHash);
    // Stale expected version still conflicts; the current one still lands.
    expect(() =>
      reg.replace("doc", 1, { id: "doc", contentHash: "sha256:" + "c".repeat(64) }),
    ).toThrow(RegistryConflictError);
    const v3 = reg.replace("doc", 2, { id: "doc", contentHash: "sha256:" + "c".repeat(64) });
    expect(v3.version).toBe(3);
    expect(v3.contentHash).not.toBe(v2.contentHash);
  });

  it("registers one descriptor-safe snapshot: accessors and proxies are rejected, never invoked", () => {
    const reg = new Registry<unknown>();
    let calls = 0;
    const artifact: Record<string, unknown> = { id: "x" };
    Object.defineProperty(artifact, "g", {
      get: () => {
        calls++;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => reg.register("getter", artifact as unknown)).toThrow(CanonicalJsonError);
    expect(calls).toBe(0);
    expect(() => reg.register("proxy", new Proxy({ id: "x" }, {}))).toThrow(/proxy/);
  });

  it("hashes and stores the same snapshot, independent of the caller's containers", () => {
    const reg = new Registry<Record<string, unknown>>();
    const artifact = Object.assign(Object.create(null), { a: { b: 1 } });
    const entry = reg.register("nullproto", artifact);
    expect(reg.get("nullproto")?.artifact).toEqual({ a: { b: 1 } });
    expect(entry.contentHash).toBe(contentHash({ a: { b: 1 } }));
  });
});
