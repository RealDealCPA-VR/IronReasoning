import { describe, expect, it } from "vitest";
import {
  CapabilityRegistry,
  compareSemanticVersion,
  defaultCapabilityRegistry,
  parseSemanticVersion,
} from "../src/runtime/capabilities.js";
import type { Capability } from "../src/runtime/capabilities.js";

function cap(name: string, version: string): Capability {
  return { name, version, run: () => ({}) };
}

describe("H2: capability versions are strict semver, compared numerically", () => {
  it("rejects malformed versions at registration", () => {
    const reg = new CapabilityRegistry();
    for (const bad of ["1.0", "1", "v1.0.0", "1.0.0-beta", "1.0.0+build", "01.0.0", "1.02.0", ""]) {
      expect(() => reg.register(cap("x", bad)), `version ${JSON.stringify(bad)}`).toThrow(
        /MAJOR\.MINOR\.PATCH/,
      );
    }
    expect(() => reg.register(cap("x", "not-a-version"))).toThrow(/MAJOR\.MINOR\.PATCH/);
  });

  it("accepts canonical versions including zero components", () => {
    const reg = new CapabilityRegistry();
    expect(() => reg.register(cap("x", "0.0.0"))).not.toThrow();
    expect(() => reg.register(cap("y", "10.20.30"))).not.toThrow();
  });

  it("compares 10 above 9 numerically (lexicographic would pick 9)", () => {
    const reg = new CapabilityRegistry();
    reg.register(cap("x", "9.0.0"));
    reg.register(cap("x", "10.0.0"));
    expect(reg.get("x").version).toBe("10.0.0");
  });

  it("orders minor and patch numerically", () => {
    const reg = new CapabilityRegistry();
    reg.register(cap("m", "1.9.0"));
    reg.register(cap("m", "1.10.0"));
    expect(reg.get("m").version).toBe("1.10.0");

    const reg2 = new CapabilityRegistry();
    reg2.register(cap("p", "1.0.9"));
    reg2.register(cap("p", "1.0.10"));
    expect(reg2.get("p").version).toBe("1.0.10");
  });

  it("keeps the default registry's money capabilities resolvable", () => {
    const reg = defaultCapabilityRegistry();
    expect(reg.get("money.add").version).toBe("1.0.0");
  });

  it("parseSemanticVersion and compareSemanticVersion agree with numeric order", () => {
    expect(parseSemanticVersion("2.3.4")).toEqual({ major: 2n, minor: 3n, patch: 4n });
    expect(
      compareSemanticVersion(parseSemanticVersion("9.0.0"), parseSemanticVersion("10.0.0")),
    ).toBeLessThan(0);
    expect(
      compareSemanticVersion(parseSemanticVersion("1.9.9"), parseSemanticVersion("1.10.0")),
    ).toBeLessThan(0);
    expect(
      compareSemanticVersion(parseSemanticVersion("1.0.9"), parseSemanticVersion("1.0.10")),
    ).toBeLessThan(0);
    expect(
      compareSemanticVersion(parseSemanticVersion("1.2.3"), parseSemanticVersion("1.2.3")),
    ).toBe(0);
  });

  it("compares components above Number.MAX_SAFE_INTEGER without numeric collapse", () => {
    // 2^53 and 2^53 + 1 collapse to the same unsafe JS number; bigint
    // components keep them distinct and ordered.
    const low = parseSemanticVersion("9007199254740992.0.0");
    const high = parseSemanticVersion("9007199254740993.0.0");
    expect(compareSemanticVersion(low, high)).toBeLessThan(0);
    expect(compareSemanticVersion(high, low)).toBeGreaterThan(0);
    expect(compareSemanticVersion(low, low)).toBe(0);

    const reg = new CapabilityRegistry();
    reg.register(cap("x", "9007199254740992.0.0"));
    reg.register(cap("x", "9007199254740993.0.0"));
    expect(reg.get("x").version).toBe("9007199254740993.0.0");
  });

  it("rejects malformed and leading-zero versions at parse time", () => {
    for (const bad of [
      "1.0",
      "1",
      "01.0.0",
      "1.01.0",
      "1.0.00",
      "1..0",
      "+1.0.0",
      " 1.0.0",
      "1.0.0 ",
      "1.0.0-beta",
      "1.0.0+build",
      "not-a-version",
    ]) {
      expect(() => parseSemanticVersion(bad), `version ${JSON.stringify(bad)}`).toThrow(
        /MAJOR\.MINOR\.PATCH/,
      );
    }
  });
});

describe("H2: registered capabilities are immutable snapshots", () => {
  it("the value AT registration is snapshotted: a pre-registration rename registers under the new name", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0");
    (c as { name: string }).name = "y";
    reg.register(c);
    // The name is snapshotted at registration; the earlier mutation is
    // irrelevant, and the stored key uses the registered name.
    expect(reg.get("y").version).toBe("1.0.0");
  });

  it("mutation attempts BEFORE seal throw and do not change the registry", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0");
    let calls = 0;
    c.run = () => {
      calls += 1;
      return { ok: true };
    };
    reg.register(c);
    // The caller tries to mutate name, version and run before the
    // registry is sealed; every attempt throws and none takes effect.
    expect(() => {
      (c as { name: string }).name = "y";
    }).toThrow(TypeError);
    expect(() => {
      (c as { version: string }).version = "9.9.9";
    }).toThrow(TypeError);
    expect(() => {
      c.run = () => ({ tampered: true });
    }).toThrow(TypeError);
    // The registry still holds the registered snapshot: same key, same
    // version, original run behavior.
    expect(reg.get("x").version).toBe("1.0.0");
    expect(reg.get("x").name).toBe("x");
    expect(reg.has("y")).toBe(false);
    expect(() => reg.get("y")).toThrow(/not found/);
    expect(reg.get("x").run(undefined)).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it("the caller's object is frozen at registration, so mutation AFTER registration throws", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0");
    reg.register(c);
    expect(Object.isFrozen(c)).toBe(true);
    expect(() => {
      (c as { name: string }).name = "y";
    }).toThrow(TypeError);
    expect(() => {
      (c as { version: string }).version = "9.9.9";
    }).toThrow(TypeError);
    expect(() => {
      c.run = () => ({ tampered: true });
    }).toThrow(TypeError);
    expect(reg.get("x").version).toBe("1.0.0");
  });

  it("objects returned by get() are frozen and mutation through them throws", () => {
    const reg = new CapabilityRegistry();
    reg.register(cap("x", "1.0.0"));
    reg.seal();
    const got = reg.get("x");
    expect(Object.isFrozen(got)).toBe(true);
    expect(() => {
      (got as { name: string }).name = "y";
    }).toThrow(TypeError);
    expect(() => {
      (got as { version: string }).version = "2.0.0";
    }).toThrow(TypeError);
    expect(() => {
      got.run = () => ({ tampered: true });
    }).toThrow(TypeError);
    expect(reg.get("x").version).toBe("1.0.0");
    expect(reg.get("x").name).toBe("x");
  });

  it("mutation attempts before seal leave get() unchanged too", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0");
    reg.register(c);
    expect(() => {
      (c as { version: string }).version = "2.0.0";
    }).toThrow(TypeError);
    expect(reg.get("x").version).toBe("1.0.0");
    reg.seal();
    expect(reg.get("x").version).toBe("1.0.0");
  });

  it("run stays a callable function on the snapshot and on the frozen original", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0");
    c.run = (input: unknown) => ({ echoed: input });
    reg.register(c);
    expect(typeof reg.get("x").run).toBe("function");
    expect(reg.get("x").run("v")).toEqual({ echoed: "v" });
    expect(typeof c.run).toBe("function");
    expect(c.run("v")).toEqual({ echoed: "v" });
  });

  it("rejects a capability without a callable run", () => {
    const reg = new CapabilityRegistry();
    expect(() =>
      reg.register({ name: "x", version: "1.0.0", run: undefined } as unknown as Capability),
    ).toThrow(/callable run/);
  });

  it("the default registry's money capabilities are frozen and still execute", () => {
    const reg = defaultCapabilityRegistry();
    const add = reg.get("money.add");
    expect(Object.isFrozen(add)).toBe(true);
    expect(() => {
      (add as { name: string }).name = "money.mul";
    }).toThrow(TypeError);
    expect(add.run({ a: "0.1", b: "0.2" })).toEqual({ sum: "0.3" });
  });
});

describe("H2: registration is descriptor-safe (no getter or proxy trap executes)", () => {
  it("rejects accessor fields without invoking any getter", () => {
    const reg = new CapabilityRegistry();
    let reads = 0;
    const c = { run: () => ({}) } as Record<string, unknown>;
    Object.defineProperty(c, "name", {
      enumerable: true,
      get() {
        reads += 1;
        return "x";
      },
    });
    Object.defineProperty(c, "version", {
      enumerable: true,
      get() {
        reads += 1;
        return "1.0.0";
      },
    });
    expect(() => reg.register(c as unknown as Capability)).toThrow(/accessors are rejected/);
    expect(reads).toBe(0);
  });

  it("rejects a Proxy capability without tripping any trap", () => {
    const reg = new CapabilityRegistry();
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get(t, p, r) {
        traps += 1;
        return Reflect.get(t, p, r);
      },
      getOwnPropertyDescriptor(t, p) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, p);
      },
      ownKeys(t) {
        traps += 1;
        return Reflect.ownKeys(t);
      },
      getPrototypeOf(t) {
        traps += 1;
        return Reflect.getPrototypeOf(t);
      },
    };
    const proxy = new Proxy(cap("x", "1.0.0"), handler);
    expect(() => reg.register(proxy as unknown as Capability)).toThrow(/must not be a Proxy/);
    expect(traps).toBe(0);
  });

  it("rejects hidden (non-enumerable) fields", () => {
    const reg = new CapabilityRegistry();
    const c = cap("x", "1.0.0") as unknown as Record<string, unknown>;
    Object.defineProperty(c, "secret", { value: "s", enumerable: false });
    expect(() => reg.register(c as unknown as Capability)).toThrow(
      /unexpected own property "secret"/,
    );
  });

  it("rejects hidden known fields and symbol-keyed properties", () => {
    const reg = new CapabilityRegistry();
    const hidden = cap("x", "1.0.0") as unknown as Record<string, unknown>;
    Object.defineProperty(hidden, "name", { value: "x", enumerable: false });
    expect(() => reg.register(hidden as unknown as Capability)).toThrow(
      /hidden fields are rejected/,
    );

    const sym = Symbol("tagged");
    const symboled = cap("x", "1.0.0") as unknown as Record<PropertyKey, unknown>;
    symboled[sym] = "payload";
    expect(() => reg.register(symboled as unknown as Capability)).toThrow(
      /symbol-keyed properties/,
    );
  });

  it("rejects unsupported prototypes (class instances, null-proto is fine)", () => {
    class Holder {}
    const reg = new CapabilityRegistry();
    const c = Object.assign(new Holder(), cap("x", "1.0.0"));
    expect(() => reg.register(c as unknown as Capability)).toThrow(/plain object/);
    // A null-prototype capability object is plain enough and must register.
    const nullProto = Object.assign(Object.create(null) as object, cap("x", "1.0.0"));
    expect(() => reg.register(nullProto as unknown as Capability)).not.toThrow();
  });

  it("rejects run functions carrying custom own state, before any registration", () => {
    const reg = new CapabilityRegistry();
    const run = (input: unknown) => ({ echoed: input });
    (run as unknown as Record<string, unknown>)["cache"] = {};
    expect(() =>
      reg.register({ name: "x", version: "1.0.0", run } as unknown as Capability),
    ).toThrow(/custom own state/);
  });

  it("freezes run: property mutation attempts after registration throw and behavior is preserved", () => {
    const reg = new CapabilityRegistry();
    const run = (input: unknown) => ({ echoed: input });
    reg.register({ name: "x", version: "1.0.0", run } as unknown as Capability);
    const stored = reg.get("x").run;
    expect(Object.isFrozen(stored)).toBe(true);
    expect(() => {
      (stored as unknown as Record<string, unknown>)["cache"] = "payload";
    }).toThrow(TypeError);
    expect((stored as unknown as Record<string, unknown>)["cache"]).toBeUndefined();
    expect(reg.get("x").run("v")).toEqual({ echoed: "v" });
    expect(run("v")).toEqual({ echoed: "v" });
  });

  it("accepts ordinary declared functions (own prototype metadata) and built-in own metadata", () => {
    function declaredRun(input: unknown): unknown {
      return { echoed: input };
    }
    const reg = new CapabilityRegistry();
    reg.register({ name: "declared", version: "1.0.0", run: declaredRun });
    expect(reg.get("declared").run("v")).toEqual({ echoed: "v" });

    // A built-in carries `name`/`length` non-writable and non-enumerable;
    // registration freezes it harmlessly and it stays callable.
    const reg2 = new CapabilityRegistry();
    reg2.register({ name: "n", version: "1.0.0", run: Number.parseInt });
    expect(reg2.get("n").run("42x")).toBe(42);
  });

  it("rejects a run whose prototype carries custom own state, before and after any read", () => {
    const reg = new CapabilityRegistry();
    function runWithState(input: unknown): unknown {
      return { echoed: input };
    }
    (runWithState.prototype as unknown as Record<string, unknown>)["cache"] = {};
    expect(() =>
      reg.register({ name: "x", version: "1.0.0", run: runWithState } as unknown as Capability),
    ).toThrow(/must be inert; own state is rejected/);
  });

  it("rejects a run whose prototype is a Proxy, a getter, or has a custom prototype chain", () => {
    function runProxy(input: unknown): unknown {
      return { echoed: input };
    }
    Object.setPrototypeOf(runProxy.prototype, null);
    Object.defineProperty(runProxy.prototype, "poison", {
      get() {
        throw new Error("getter invoked");
      },
      enumerable: true,
    });
    const reg = new CapabilityRegistry();
    expect(() =>
      reg.register({ name: "x", version: "1.0.0", run: runProxy } as unknown as Capability),
    ).toThrow(/own state is rejected|accessors are rejected/);

    function runCustomProto(input: unknown): unknown {
      return { echoed: input };
    }
    Object.setPrototypeOf(runCustomProto.prototype, { inherited: true });
    const reg2 = new CapabilityRegistry();
    expect(() =>
      reg2.register({ name: "x", version: "1.0.0", run: runCustomProto } as unknown as Capability),
    ).toThrow(/plain object; custom prototypes are rejected/);

    function runProxyProto(input: unknown): unknown {
      return { echoed: input };
    }
    let traps = 0;
    const proxyProto = new Proxy(Object.prototype, {
      ownKeys() {
        traps += 1;
        return [];
      },
    });
    Object.setPrototypeOf(runProxyProto, proxyProto);
    Object.setPrototypeOf(runProxyProto.prototype, null);
    (runProxyProto as unknown as { prototype: unknown }).prototype = proxyProto;
    const reg3 = new CapabilityRegistry();
    expect(() =>
      reg3.register({ name: "x", version: "1.0.0", run: runProxyProto } as unknown as Capability),
    ).toThrow(/must not be a Proxy/);
    expect(traps).toBe(0);
  });

  it("rejects a run whose internal prototype is custom, even when mutated after the attempt", () => {
    const reg = new CapabilityRegistry();
    function runCustomProto(input: unknown): unknown {
      return { echoed: input };
    }
    // A custom internal [[Prototype]] is inherited mutable state, distinct
    // from the function's own `.prototype` property.
    Object.setPrototypeOf(runCustomProto, { mutable: true });
    expect(() =>
      reg.register({ name: "x", version: "1.0.0", run: runCustomProto } as unknown as Capability),
    ).toThrow(/Function\.prototype or null/);
    // Mutating that inherited prototype after the rejected registration
    // attempt cannot sneak the function through a later registration.
    const inherited = Object.getPrototypeOf(runCustomProto) as { mutable?: unknown };
    inherited.mutable = "changed";
    Object.setPrototypeOf(runCustomProto, { mutable: "again" });
    const reg2 = new CapabilityRegistry();
    expect(() =>
      reg2.register({ name: "x", version: "1.0.0", run: runCustomProto } as unknown as Capability),
    ).toThrow(/Function\.prototype or null/);
    // A Proxy internal prototype is rejected by identity comparison alone:
    // no trap on it ever fires.
    let traps = 0;
    const proxyProto = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          traps += 1;
          return undefined;
        },
      },
    );
    function runProxyInternal(input: unknown): unknown {
      return { echoed: input };
    }
    Object.setPrototypeOf(runProxyInternal, proxyProto);
    const reg3 = new CapabilityRegistry();
    expect(() =>
      reg3.register({
        name: "x",
        version: "1.0.0",
        run: runProxyInternal,
      } as unknown as Capability),
    ).toThrow(/Function\.prototype or null/);
    expect(traps).toBe(0);
    // Both allowed internal prototypes still register: Function.prototype
    // (arrows, declared functions) and null.
    const arrowRun = (input: unknown) => ({ echoed: input });
    expect(() => reg3.register({ name: "arrow", version: "1.0.0", run: arrowRun })).not.toThrow();
    const nullProtoRun = (input: unknown) => ({ echoed: input });
    Object.setPrototypeOf(nullProtoRun, null);
    expect(() =>
      reg3.register({ name: "null-proto", version: "1.0.0", run: nullProtoRun }),
    ).not.toThrow();
    expect(reg3.get("null-proto").run("v")).toEqual({ echoed: "v" });
  });

  it("freezes the retained prototype: post-registration mutation cannot alter behavior", () => {
    const reg = new CapabilityRegistry();
    let mode = "plain";
    function declaredRun(input: unknown): unknown {
      return { echoed: input, mode };
    }
    reg.register({ name: "declared", version: "1.0.0", run: declaredRun });
    expect(Object.isFrozen(declaredRun.prototype)).toBe(true);
    expect(() => {
      (declaredRun.prototype as unknown as Record<string, unknown>)["cache"] = "payload";
    }).toThrow(TypeError);
    expect(() => {
      "use strict";
      Object.setPrototypeOf(declaredRun.prototype, null);
    }).toThrow(TypeError);
    expect((declaredRun.prototype as unknown as Record<string, unknown>)["cache"]).toBeUndefined();
    expect(reg.get("declared").run("v")).toEqual({ echoed: "v", mode });
    // Changing the closure variable alters behavior -- the documented
    // closure limit -- but no property path can.
    mode = "changed";
    expect(reg.get("declared").run("v")).toEqual({ echoed: "v", mode: "changed" });
  });

  it("rejects a non-string inputSchemaHint and accepts string hints", () => {
    const reg = new CapabilityRegistry();
    expect(() =>
      reg.register({
        name: "x",
        version: "1.0.0",
        inputSchemaHint: { type: "object" } as unknown as string,
        run: () => ({}),
      } as unknown as Capability),
    ).toThrow(/inputSchemaHint must be a string/);
    expect(() =>
      reg.register({
        name: "x",
        version: "1.0.0",
        inputSchemaHint: '{"type": "object"}',
        run: () => ({}),
      }),
    ).not.toThrow();
    // An absent hint and an explicitly undefined hint are both fine.
    expect(() => reg.register(cap("absent", "1.0.0"))).not.toThrow();
    expect(() =>
      reg.register({
        name: "undefined-hint",
        version: "1.0.0",
        inputSchemaHint: undefined,
        run: () => ({}),
      } as unknown as Capability),
    ).not.toThrow();
  });

  it("keeps the object-valued hint out of the frozen snapshot when rejected, retains string hints", () => {
    const reg = new CapabilityRegistry();
    reg.register({
      name: "hinted",
      version: "1.0.0",
      inputSchemaHint: '{"a": Money}',
      run: () => ({}),
    });
    expect(reg.get("hinted").inputSchemaHint).toBe('{"a": Money}');
  });
});
