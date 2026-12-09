import { describe, expect, it } from "vitest";
import { types } from "node:util";
import { TOOL_PERMISSIONS, requiredPermissionForTool } from "../src/domain/permissions.js";
import { validateLimitsWithinBounds } from "../src/domain/limits.js";
import { CapabilityRegistry } from "../src/runtime/capabilities.js";
import { compileGraph } from "../src/compiler/compile.js";
import { compiledGraphToRuntimeGraph } from "../src/runtime/compiled-graph.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import { defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

describe("finding 1: TOOL_PERMISSIONS is immutable, null-prototype, own-key-only", () => {
  it("is frozen, has no prototype and no inherited entries", () => {
    expect(Object.isFrozen(TOOL_PERMISSIONS)).toBe(true);
    expect(Object.getPrototypeOf(TOOL_PERMISSIONS)).toBe(null);
    expect(Object.getOwnPropertyNames(TOOL_PERMISSIONS).sort()).toEqual([
      "ledger.append",
      "lexical.search",
      "local-model:inference",
      "money.add",
      "money.invariant",
      "money.subtract",
      "registry.read",
    ]);
  });

  it("never authorizes inherited, polluted or remote names", () => {
    // A hostile-key write throws (frozen + non-extensible): pollution cannot
    // create a route even by accident.
    expect(() => {
      (TOOL_PERMISSIONS as Record<string, unknown>)["__proto__"] = "network-local-model";
    }).toThrow();
    expect(requiredPermissionForTool("remote-model:inference")).toBeUndefined();
    expect(requiredPermissionForTool("toString")).toBeUndefined();
    expect(requiredPermissionForTool("constructor")).toBeUndefined();
    expect(requiredPermissionForTool("hasOwnProperty")).toBeUndefined();
    // The only entry in the vocabulary still resolves.
    expect(requiredPermissionForTool("local-model:inference")).toBe("network-local-model");
  });
});

describe("finding 2: capability registration is descriptor-safe and snapshotted", () => {
  it("rejects Proxy and accessor fields without executing traps", () => {
    let trapped = false;
    const hostile = new Proxy(
      {},
      {
        get() {
          trapped = true;
          return undefined;
        },
      },
    );
    const reg = new CapabilityRegistry();
    expect(() => reg.register(hostile as never)).toThrow(/must not be a Proxy/);
    expect(() =>
      reg.register({
        name: "x",
        get version() {
          trapped = true;
          return "1.0.0";
        },
        run() {},
      } as never),
    ).toThrow(/accessors are rejected/);
    expect(trapped).toBe(false);
  });

  it("rejects sparse and non-canonical outputs arrays without invoking anything", () => {
    const reg = new CapabilityRegistry();
    const sparse = ["a"] as unknown as string[];
    // Sparse array: index 1 exists as a hole.
    (sparse as unknown as { length: number }).length = 3;
    expect(() =>
      reg.register({ name: "s", version: "1.0.0", outputs: sparse, run() {} } as never),
    ).toThrow(/outputs must be/);
    expect(() =>
      reg.register({ name: "s", version: "1.0.0", outputs: ["a", "a"], run() {} } as never),
    ).toThrow(/duplicates/);
    expect(() =>
      reg.register({ name: "s", version: "1.0.0", outputs: [""], run() {} } as never),
    ).toThrow(/outputs must be/);
  });

  it("clones outputs and deep-freezes the snapshot; caller mutations cannot reach it", () => {
    const reg = new CapabilityRegistry();
    const outputs = ["sum", "diff"];
    const cap = { name: "x", version: "1.0.0", outputs, run() {} };
    reg.register(cap);
    const snapshot = reg.get("x");
    expect(snapshot.outputs).not.toBe(outputs);
    // Mutating the caller's array after registration changes nothing.
    (outputs as string[]).push("evil");
    outputs[0] = "evil";
    expect(reg.get("x").outputs).toEqual(["sum", "diff"]);
    // The registry snapshot itself is deeply frozen.
    expect(Object.isFrozen(reg.get("x"))).toBe(true);
    expect(Object.isFrozen(reg.get("x").outputs)).toBe(true);
    expect(() => (reg.get("x").outputs as string[]).push("evil")).toThrow();
  });
});

describe("finding 3: compileGraph validates limits as an exact canonical shape", () => {
  const goodLimits = { maxNodes: 5, maxEdges: 5, maxFanIn: 3, maxFanOut: 3, maxLoopIterations: 2 };
  const node = {
    id: "a",
    op: "local-model:inference",
    outputType: "text",
    inputTypes: [],
  };

  function compile(limits: unknown) {
    return compileGraph({
      nodes: [node],
      edges: [],
      limits: limits as never,
      grantedCapabilities: ["local-model:inference"],
    });
  }

  it("rejects extra and missing keys", async () => {
    await expect(compile({ ...goodLimits, extra: 1 })).rejects.toThrow(/unknown property "extra"/);
    const { maxFanIn: _omitted, ...missing } = goodLimits;
    void _omitted;
    await expect(compile(missing)).rejects.toThrow(/missing "maxFanIn"/);
  });

  it("rejects proxies and accessor-valued limits before any value is read", async () => {
    let read = false;
    const proxied = new Proxy({ ...goodLimits }, { get: () => ((read = true), 1) });
    await expect(compile(proxied)).rejects.toThrow(/must not be a Proxy/);
    expect(read).toBe(false);
    const accessor = { ...goodLimits };
    Object.defineProperty(accessor, "maxNodes", {
      get() {
        return 5;
      },
    });
    await expect(compile(accessor)).rejects.toThrow(/must be a data property/);
  });

  it("produces artifacts that always pass runtime shape validation", async () => {
    const compiled = await compileGraph({
      nodes: [
        { id: "a", op: "money.add", outputType: "money", inputTypes: ["money", "money"] },
        { id: "b", op: "money.add", outputType: "money", inputTypes: ["money", "money"] },
      ],
      edges: [{ from: "a", to: "b", inputIndex: 0 }],
      limits: { ...goodLimits, maxLoopIterations: 2 },
      grantedCapabilities: ["money.add"],
    });
    // compiledGraphToRuntimeGraph throws CompiledGraphError on any shape
    // mismatch, so a clean lower proves parity.
    expect(() => compiledGraphToRuntimeGraph(compiled)).not.toThrow();
  });
});

describe("finding 5: safeDescribe never calls String or conversion hooks on callables", () => {
  it("describes a hostile callable with zero hooks", () => {
    let hooks = 0;
    const hostile: unknown = Object.defineProperties(function () {}, {
      toString: {
        value() {
          hooks += 1;
          return "evil";
        },
      },
      [Symbol.toPrimitive]: {
        value() {
          hooks += 1;
          return "evil";
        },
      },
      toJSON: {
        value() {
          hooks += 1;
        },
      },
    });
    const errors = validateLimitsWithinBounds({
      ...{
        maxLoopIterations: hostile as never,
        maxUnits: 1,
        maxRetriesPerUnit: 1,
        maxRunTimeMs: 1,
      },
    } as never);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(" ")).toMatch(/function/);
    expect(hooks).toBe(0);
    expect(types.isProxy(hostile)).toBe(false);
  });

  it("uses a static tag even for an accessor-name function", () => {
    let read = false;
    const hostile: unknown = Object.defineProperty(function () {}, "name", {
      get() {
        read = true;
        return "evil";
      },
    });
    const errors = validateLimitsWithinBounds({
      maxLoopIterations: hostile as never,
      maxUnits: 1,
      maxRetriesPerUnit: 1,
      maxRunTimeMs: 1,
    } as never);
    expect(errors.join(" ")).toMatch(/function/);
    expect(read).toBe(false);
  });
});

describe("finding 6: Scheduler.run is safe for hostile node ids", () => {
  it("keeps __proto__/constructor outputs as own data, never a prototype change", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
    }).run({
      id: "g-hostile-ids",
      nodes: [
        { id: "__proto__", op: "money.add", input: { a: "1", b: "2" } },
        { id: "constructor", op: "money.add", input: { a: "3", b: "4" } },
        { id: "prototype", op: "money.add", input: { a: "5", b: "6" } },
      ],
    } as never);
    expect(result.status).toBe("completed");
    const outputs = result.outputs as Record<string, unknown>;
    expect(Object.getPrototypeOf(outputs)).toBe(null);
    expect(Object.prototype.hasOwnProperty.call(outputs, "__proto__")).toBe(true);
    expect(outputs["__proto__"]).toEqual({ sum: "3" });
    expect(outputs["constructor"]).toEqual({ sum: "7" });
    expect(outputs["prototype"]).toEqual({ sum: "11" });
    expect(Object.getPrototypeOf(Object.prototype as object)).toBe(null);
  });
});

describe("finding 7: contentHash schema exactly matches semantic validation", () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  const HASH = '"pattern": "^sha256:[0-9a-f]{64}$"';

  it("graph and reasoning-unit schemas require sha256: plus 64 lowercase hex", () => {
    for (const file of ["schemas/graph.schema.json", "schemas/reasoning-unit.schema.json"]) {
      const raw = readFileSync(join(ROOT, file), "utf8");
      expect(raw).toContain(HASH);
      expect(raw).not.toMatch(/\[a-z0-9-\]\+:\[0-9a-f\]\{8,128\}/);
    }
  });
});
