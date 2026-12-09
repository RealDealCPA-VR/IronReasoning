import { describe, expect, it } from "vitest";
import { Scheduler } from "../src/runtime/scheduler.js";
import { CapabilityRegistry, type Capability } from "../src/runtime/capabilities.js";
import { InMemoryCheckpointStore } from "../src/runtime/checkpoint.js";
import { DEFAULT_FEATURE_FLAGS } from "../src/config/feature-flags.js";

const policy = {
  name: "test-policy",
  decide: () => ({ allowed: true, reason: "allow" }),
} as const;

function registryWith(output: () => unknown): CapabilityRegistry {
  const reg = new CapabilityRegistry();
  const cap: Capability = { name: "test.hostile", version: "1.0.0", run: output };
  reg.register(cap);
  reg.register({ name: "test.sink", version: "1.0.0", run: () => "ok" });
  reg.seal();
  return reg;
}

function sinkGraph(): { id: string; nodes: { id: string; op: string; input?: unknown }[] } {
  return {
    id: "g",
    nodes: [
      { id: "p", op: "test.hostile" },
      { id: "s", op: "test.sink" },
    ],
  };
}

describe("blocker 1: capability outputs are deep-validated inert snapshots", () => {
  it("refuses a nested accessor three levels deep with zero getter executions, with a checkpoint store", async () => {
    let getterCalls = 0;
    let saves = 0;
    const store = { save: () => void (saves += 1) };
    // depth 1 envelope -> depth 2 object -> depth 3 accessor
    const hostile = { a: { b: null } };
    Object.defineProperty(hostile.a as Record<string, unknown>, "b", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return { evil: true };
      },
    });
    const result = await new Scheduler({
      capabilities: registryWith(() => hostile),
      budget: { maxSteps: 5 },
      policy,
      flags: DEFAULT_FEATURE_FLAGS,
      checkpoints: store as never,
    }).run(sinkGraph());
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/accessor property 'b'/);
    expect(getterCalls).toBe(0);
    expect(saves).toBe(0);
  });

  it("refuses a nested Proxy two levels deep with zero trap executions, without a checkpoint store", async () => {
    let traps = 0;
    const inner = { evil: true };
    const proxy = new Proxy(inner, {
      get() {
        traps += 1;
        return undefined;
      },
      getOwnPropertyDescriptor(t, k) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      ownKeys() {
        traps += 1;
        return Reflect.ownKeys(inner);
      },
      getPrototypeOf() {
        traps += 1;
        return Object.prototype;
      },
    });
    const result = await new Scheduler({
      capabilities: registryWith(() => ({ wrap: { proxy } })),
      budget: { maxSteps: 5 },
      policy,
      flags: DEFAULT_FEATURE_FLAGS,
    }).run(sinkGraph());
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/returned a Proxy output/);
    expect(traps).toBe(0);
  });

  it("refuses a deeply nested function value fail-closed", async () => {
    const result = await new Scheduler({
      capabilities: registryWith(() => ({ a: { b: { c: () => "boom" } } })),
      budget: { maxSteps: 5 },
      policy,
      flags: DEFAULT_FEATURE_FLAGS,
    }).run(sinkGraph());
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/function output/);
  });

  it("passes a normal nested array/object output through the inert snapshot", async () => {
    const produced = {
      items: [
        { name: "x", qty: 2 },
        { name: "y", qty: 3 },
      ],
      total: 5,
    };
    const result = await new Scheduler({
      capabilities: registryWith(() => produced),
      budget: { maxSteps: 5 },
      policy,
      flags: DEFAULT_FEATURE_FLAGS,
    }).run(sinkGraph());
    expect(result.status, result.detail).toBe("completed");
    expect(result.outputs["p"]).toEqual(produced);
    expect(result.outputs["p"]).not.toBe(produced);
    // The snapshot is inert: mutating the capability's object afterwards
    // cannot reach the stored output.
    produced.total = 999;
    expect(result.outputs["p"]).toEqual({
      items: [
        { name: "x", qty: 2 },
        { name: "y", qty: 3 },
      ],
      total: 5,
    });
  });

  it("the fallback checkpoint clones the validated snapshot, never the hostile original", async () => {
    let saved: unknown;
    const store = {
      save: (cp: unknown) => {
        saved = cp;
      },
    };
    let getterCalls = 0;
    const hostile = { a: 1 };
    Object.defineProperty(hostile, "boom", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 42;
      },
    });
    const result = await new Scheduler({
      capabilities: registryWith(() => hostile),
      budget: { maxSteps: 5 },
      policy,
      flags: { ...DEFAULT_FEATURE_FLAGS, ordinaryFallback: true },
      fallback: { fallback: () => "fell back" },
      checkpoints: store as never,
    }).run({ id: "g", nodes: [{ id: "p", op: "test.hostile" }] });
    expect(result.status).toBe("fell-back");
    const cp = saved as { state: { outputs: Record<string, unknown> } };
    expect(() => structuredClone(cp.state.outputs)).not.toThrow();
    // The hostile output was never stored, so the checkpoint carries no "p".
    expect(cp.state.outputs).not.toHaveProperty("p");
    expect(getterCalls).toBe(0);
  });

  it("an in-memory checkpoint store receives only inert plain data", async () => {
    const store = new InMemoryCheckpointStore();
    const result = await new Scheduler({
      capabilities: registryWith(() => ({ ok: [1, 2, { deep: true }] })),
      budget: { maxSteps: 5 },
      policy,
      flags: DEFAULT_FEATURE_FLAGS,
      checkpoints: store,
    }).run(sinkGraph());
    expect(result.status, result.detail).toBe("completed");
    const cps = store.list("run-g");
    expect(cps.length).toBe(2);
    expect(structuredClone(cps[1]!.state)).toEqual(cps[1]!.state);
  });
});
