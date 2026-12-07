import { describe, expect, it } from "vitest";
import {
  assertCanonicalJson,
  canonicalJson,
  canonicalSnapshot,
  CanonicalJsonError,
  keySortedJson,
} from "../src/shared/canonical-json.js";

const rejects = (value: unknown, pattern?: RegExp): void => {
  expect(() => assertCanonicalJson(value)).toThrow(CanonicalJsonError);
  if (pattern) expect(() => assertCanonicalJson(value)).toThrow(pattern);
};

describe("assertCanonicalJson", () => {
  it("accepts canonical scalars, dense arrays and plain objects", () => {
    expect(() => assertCanonicalJson({ a: [1, "x", true, null, { b: -2.5 }] })).not.toThrow();
    expect(() => assertCanonicalJson(Object.assign(Object.create(null), { a: 1 }))).not.toThrow();
  });

  it("rejects undefined, functions, symbols and bigint", () => {
    rejects(undefined);
    rejects({ a: undefined });
    rejects(() => 1);
    rejects(Symbol("s"));
    rejects({ a: Symbol("s") });
    rejects(1n);
    rejects({ a: 1n });
  });

  it("rejects non-finite numbers", () => {
    rejects(Number.NaN);
    rejects(Number.POSITIVE_INFINITY);
  });

  it("rejects non-plain prototypes", () => {
    rejects(new Date(0));
    rejects(new Map([["a", 1]]));
    class Thing {
      value = 1;
    }
    rejects({ wrapped: new Thing() });
  });

  it("rejects accessor properties", () => {
    const o: Record<string, unknown> = {};
    Object.defineProperty(o, "a", { get: () => 1, enumerable: true, configurable: true });
    rejects(o, /accessor/);
  });

  it("rejects non-enumerable and non-writable own data properties", () => {
    const hidden: Record<string, unknown> = { a: 1 };
    Object.defineProperty(hidden, "b", { value: 2, enumerable: false, configurable: true });
    rejects(hidden, /non-enumerable/);
    const frozen: Record<string, unknown> = { a: 1 };
    Object.freeze(frozen);
    rejects(frozen, /non-writable/);
  });

  it("rejects symbol-keyed properties", () => {
    const o: Record<PropertyKey, unknown> = { a: 1 };
    o[Symbol("k")] = 2;
    rejects(o, /symbol-keyed/);
  });

  it("rejects sparse arrays, holes and array non-index properties", () => {
    const sparse: unknown[] = new Array(2);
    sparse[0] = 1;
    rejects(sparse, /sparse array hole/);
    const arr: unknown[] = [1, 2];
    (arr as unknown as Record<string, unknown>)["extra"] = 3;
    rejects(arr, /unsupported own property "extra" on array/);
  });

  it("rejects accessor and non-writable array index properties", () => {
    const arr: unknown[] = [1];
    Object.defineProperty(arr, "0", { get: () => 1, enumerable: true, configurable: true });
    rejects(arr, /enumerable writable value/);
    const frozen: unknown[] = [1, 2];
    Object.freeze(frozen);
    rejects(frozen, /array index is not an enumerable writable value/);
  });

  it("rejects cycles without overflowing the stack", () => {
    const o: Record<string, unknown> = { name: "root" };
    o["self"] = o;
    const a: unknown[] = [];
    a.push(a);
    rejects(o, /cyclic/);
    rejects(a, /cyclic/);
  });

  it("rejects a hostile prototype without reading its constructor", () => {
    let reads = 0;
    const hostileProto: Record<string, unknown> = {};
    Object.defineProperty(hostileProto, "constructor", {
      get: () => {
        reads++;
        throw new Error("constructor getter executed");
      },
      configurable: true,
    });
    const o: object = Object.create(hostileProto);
    expect(() => assertCanonicalJson(o)).toThrow(CanonicalJsonError);
    expect(reads).toBe(0);
  });

  it("requires own index properties and recurses via own descriptors, never inherited indices", () => {
    let reads = 0;
    Object.defineProperty(Array.prototype, "1", {
      get: () => {
        reads++;
        return "inherited";
      },
      configurable: true,
    });
    try {
      // A hole masked by an inherited index must still be a sparse rejection,
      // and the inherited getter must never execute.
      const sparse: unknown[] = new Array(2);
      sparse[0] = 1;
      rejects(sparse, /sparse array hole/);
      // A dense array is walked through its own data descriptors, so the
      // inherited index getter is still not consulted.
      expect(() => assertCanonicalJson([1, 2])).not.toThrow();
      expect(reads).toBe(0);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)["1"];
    }
    expect(reads).toBe(0);
  });

  it("allowFrozen accepts frozen containers for the ledger boundary, default stays strict", () => {
    const frozen = Object.freeze({ a: Object.freeze([1, { b: 2 }]) });
    expect(() => assertCanonicalJson(frozen)).toThrow(/non-writable/);
    expect(() => assertCanonicalJson(frozen, "$", { allowFrozen: true })).not.toThrow();
    // The relaxation changes nothing else: accessors and holes stay rejected.
    const hostile: Record<string, unknown> = { a: 1 };
    Object.defineProperty(hostile, "g", { get: () => 1, enumerable: true, configurable: true });
    expect(() => assertCanonicalJson(hostile, "$", { allowFrozen: true })).toThrow(/accessor/);
  });

  it("rejects Proxy objects and arrays recursively, before any trap can fire", () => {
    let traps = 0;
    const counting = new Proxy(
      { a: 1 },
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
    rejects(counting, /proxy/);
    expect(traps).toBe(0);
    // Recursively: a proxy nested anywhere poisons the whole value.
    rejects({ nested: new Proxy({ a: 1 }, {}) }, /proxy/);
    rejects([new Proxy([1], {})], /proxy/);
    rejects(new Proxy([1, 2], {}), /proxy/);
  });
});

describe("descriptor-driven serialization", () => {
  it("treats a toJSON own property as ordinary data, never a hook", () => {
    // A function-valued toJSON is rejected like any function; JSON.stringify
    // on containers would instead have invoked it.
    rejects({ toJSON: () => "x" }, /function/);
    // A data-valued toJSON is an ordinary key, serialized as such.
    expect(canonicalJson({ toJSON: 42, a: 1 })).toBe('{"a":1,"toJSON":42}');
  });

  it("keySortedJson serializes from own data descriptors and never invokes accessors", () => {
    let calls = 0;
    const o: Record<string, unknown> = { a: 1 };
    Object.defineProperty(o, "g", {
      get: () => {
        calls++;
        return 2;
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => keySortedJson(o)).toThrow(CanonicalJsonError);
    expect(calls).toBe(0);
    expect(keySortedJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });
});

describe("canonicalSnapshot", () => {
  it("copies via descriptors and never invokes accessors", () => {
    let calls = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "g", {
      get: () => {
        calls++;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => canonicalSnapshot(hostile)).toThrow(CanonicalJsonError);
    expect(calls).toBe(0);
  });

  it("returns an independent null-prototype deep copy", () => {
    const src = { b: 2, a: { c: [1, { d: 3 }] } };
    const copy = canonicalSnapshot(src) as Record<string, unknown>;
    (src.a as { c: unknown[] }).c.push("mutated");
    expect(copy).toEqual({ b: 2, a: { c: [1, { d: 3 }] } });
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.getPrototypeOf(copy["a"])).toBeNull();
    const arr = canonicalSnapshot([1, [2]]) as unknown[];
    expect(Array.isArray(arr)).toBe(true);
    expect(arr).toEqual([1, [2]]);
  });

  it("honors allowFrozen and rejects proxies", () => {
    const frozen = Object.freeze({ a: Object.freeze([1]) });
    expect(() => canonicalSnapshot(frozen)).toThrow(/non-writable/);
    expect(canonicalSnapshot(frozen, { allowFrozen: true })).toEqual({ a: [1] });
    expect(() => canonicalSnapshot(new Proxy({}, {}))).toThrow(/proxy/);
  });
});

describe("canonicalJson", () => {
  it("key-sorts recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: 2 } })).toBe('{"a":{"c":2,"d":1},"b":1}');
  });

  it("fails when JSON.stringify would return undefined", () => {
    expect(() => keySortedJson(undefined)).toThrow(CanonicalJsonError);
  });
});
