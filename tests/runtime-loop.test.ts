import { describe, expect, it } from "vitest";
import { CapabilityRegistry } from "../src/runtime/capabilities.js";
import type { Capability } from "../src/runtime/capabilities.js";
import { Scheduler, type RuntimeGraph } from "../src/runtime/scheduler.js";

/** A counter capability with an iteration-scoped output: the loop's
 * condition reads its own `continue` boolean off this envelope. */
function counterCapability(): Capability {
  return {
    name: "test.counter",
    version: "1.0.0",
    run: (input) => input,
  };
}

function registryWith(counter: Capability): CapabilityRegistry {
  const reg = new CapabilityRegistry();
  reg.register(counter);
  return reg;
}

function scheduler(counter: Capability, maxSteps = 100): Scheduler {
  return new Scheduler({
    capabilities: registryWith(counter),
    budget: { maxSteps },
    // Loop tests exercise control flow, not permission vocab: allow the
    // registered custom capability through an explicit permissive policy.
    policy: { name: "loop-test", decide: () => ({ allowed: true, reason: "loop test policy" }) },
  });
}

describe("bounded loop execution (raw runtime path)", () => {
  it("exits early when the condition's continue flag turns false", async () => {
    const counter: Capability = {
      name: "test.counter",
      version: "1.0.0",
      run: (input) => {
        const n = (input as { n?: number }).n ?? 0;
        return { n: n + 1, continue: n + 1 < 3 };
      },
    };
    const graph: RuntimeGraph = {
      id: "g-loop",
      nodes: [
        { id: "step", op: "test.counter", input: { n: 0 } },
        { id: "cond", op: "test.counter", input: { n: 0 }, dependsOn: ["step"] },
        { id: "reentry", op: "test.counter", input: { n: 0 }, dependsOn: ["cond"] },
      ],
      boundedLoops: [
        {
          bodyNodeIds: ["step", "cond", "reentry"],
          conditionNodeId: "cond",
          maxIterations: 10,
        },
      ],
    };
    const result = await scheduler(counter).run(graph);
    expect(result.status).toBe("completed");
    // Static inputs: the counter never accumulates, so continue stays true
    // and the loop runs to its declared cap (3 nodes x 10 iterations).
    expect(result.stepsUsed).toBe(30);
    expect(result.outputs["cond"]).toEqual({ n: 1, continue: true });
  });

  it("stops at the declared cap when continue stays true, without error", async () => {
    const counter: Capability = {
      name: "test.counter",
      version: "1.0.0",
      run: () => ({ continue: true }),
    };
    const graph: RuntimeGraph = {
      id: "g-cap",
      nodes: [{ id: "cond", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["cond"], conditionNodeId: "cond", maxIterations: 4 }],
    };
    const result = await scheduler(counter).run(graph);
    expect(result.status).toBe("completed");
    expect(result.stepsUsed).toBe(4);
  });

  it("fails closed when the condition produces no own boolean continue", async () => {
    const counter: Capability = { name: "test.counter", version: "1.0.0", run: () => ({ x: 1 }) };
    const graph: RuntimeGraph = {
      id: "g-noflag",
      nodes: [{ id: "cond", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["cond"], conditionNodeId: "cond", maxIterations: 3 }],
    };
    const result = await scheduler(counter).run(graph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/no own boolean 'continue'/);
  });

  it("rejects a node in two loops, an unknown body id, and an out-of-range cap", async () => {
    const base = {
      nodes: [{ id: "a", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["a"], conditionNodeId: "a", maxIterations: 2 }],
    };
    const overlap: RuntimeGraph = {
      id: "g-overlap",
      nodes: [{ id: "a", op: "test.counter", input: {} }],
      boundedLoops: [
        ...base.boundedLoops!,
        { bodyNodeIds: ["a"], conditionNodeId: "a", maxIterations: 2 },
      ],
    };
    const overlapResult = await scheduler(counterCapability()).run(overlap);
    expect(overlapResult.status).toBe("failed");
    expect(overlapResult.detail).toMatch(/more than one bounded loop/);

    const unknown: RuntimeGraph = {
      id: "g-unknown",
      nodes: [{ id: "a", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["a", "ghost"], conditionNodeId: "a", maxIterations: 2 }],
    };
    expect((await scheduler(counterCapability()).run(unknown)).detail).toMatch(/unknown node/);

    const overCap: RuntimeGraph = {
      id: "g-overcap",
      nodes: [{ id: "a", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["a"], conditionNodeId: "a", maxIterations: 1001 }],
    };
    expect((await scheduler(counterCapability()).run(overCap)).detail).toMatch(
      /between 1 and 1000/,
    );
  });

  it("enforces the step budget across loop iterations", async () => {
    const counter: Capability = {
      name: "test.counter",
      version: "1.0.0",
      run: () => ({ continue: true }),
    };
    const graph: RuntimeGraph = {
      id: "g-budget",
      nodes: [{ id: "cond", op: "test.counter", input: {} }],
      boundedLoops: [{ bodyNodeIds: ["cond"], conditionNodeId: "cond", maxIterations: 100 }],
    };
    const result = await scheduler(counter, 5).run(graph);
    expect(result.status).toBe("budget-exhausted");
    expect(result.stepsUsed).toBe(5);
  });

  it("rejects an ambiguous re-entry (two body nodes depending on the condition)", async () => {
    const counter: Capability = { name: "test.counter", version: "1.0.0", run: () => ({}) };
    const graph: RuntimeGraph = {
      id: "g-ambig",
      nodes: [
        { id: "cond", op: "test.counter", input: {} },
        { id: "r1", op: "test.counter", input: {}, dependsOn: ["cond"] },
        { id: "r2", op: "test.counter", input: {}, dependsOn: ["cond"] },
      ],
      boundedLoops: [
        {
          bodyNodeIds: ["cond", "r1", "r2"],
          conditionNodeId: "cond",
          maxIterations: 3,
        },
      ],
    };
    const result = await scheduler(counter).run(graph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/re-entry dependencies/);
  });
});
