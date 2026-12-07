import { describe, expect, it } from "vitest";
import { defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import { FALLBACK_CAPABILITY, Scheduler, type RuntimeGraph } from "../src/runtime/scheduler.js";
import { FailClosedPolicy } from "../src/policy/index.js";
import { DEFAULT_FEATURE_FLAGS, resolveFeatureFlags } from "../src/config/feature-flags.js";

const graph: RuntimeGraph = {
  id: "g-h2-fallback",
  nodes: [{ id: "boom", op: "missing.capability", input: {} }],
};

/** Policy that allows the (missing) node capability and the fallback. */
function permissivePolicy(): FailClosedPolicy {
  return new FailClosedPolicy([
    { id: "allow-node", capability: "missing.capability", effect: "allow" },
    { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
  ]);
}

describe("H2: ordinary fallback requires the ordinaryFallback flag AND policy", () => {
  it("refuses the fallback when no flags are supplied (default is disabled)", async () => {
    let called = false;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissivePolicy(),
      fallback: {
        fallback() {
          called = true;
          return { answer: "nope" };
        },
      },
    }).run(graph);

    expect(result.status).toBe("failed");
    expect(result.fallbackResult).toBeUndefined();
    expect(called).toBe(false);
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("refuses the fallback when the flag is explicitly disabled", async () => {
    let called = false;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissivePolicy(),
      flags: resolveFeatureFlags({ ordinaryFallback: false }),
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    }).run(graph);

    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("refuses the fallback when the narrow flagCheck denies it", async () => {
    let called = false;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissivePolicy(),
      flagCheck: () => false,
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    }).run(graph);

    expect(result.status).toBe("failed");
    expect(called).toBe(false);
  });

  it("refuses the fallback when the flag is enabled but policy denies it", async () => {
    let called = false;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: new FailClosedPolicy([
        { id: "allow-node", capability: "missing.capability", effect: "allow" },
        { id: "deny-fallback", capability: FALLBACK_CAPABILITY, effect: "deny" },
      ]),
      flags: resolveFeatureFlags({ ordinaryFallback: true }),
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    }).run(graph);

    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/fallback denied by policy/);
  });

  it("runs the fallback when the flag is enabled and policy allows it", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissivePolicy(),
      flags: resolveFeatureFlags({ ordinaryFallback: true }),
      fallback: {
        fallback() {
          return { answer: "ordinary reasoning" };
        },
      },
    }).run(graph);

    expect(result.status).toBe("fell-back");
    expect(result.fallbackResult).toEqual({ answer: "ordinary reasoning" });
  });

  it("honors a narrow flagCheck that enables the fallback without full flags", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissivePolicy(),
      flagCheck: (name) => name === "ordinaryFallback",
      fallback: {
        fallback() {
          return { answer: "ordinary reasoning" };
        },
      },
    }).run(graph);

    expect(result.status).toBe("fell-back");
  });

  it("keeps DEFAULT_FEATURE_FLAGS.ordinaryFallback false and frozen", () => {
    expect(DEFAULT_FEATURE_FLAGS.ordinaryFallback).toBe(false);
    expect(Object.isFrozen(DEFAULT_FEATURE_FLAGS)).toBe(true);
  });
});
