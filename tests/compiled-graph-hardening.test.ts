import { describe, expect, it } from "vitest";
import { compileGraph, type CompiledGraph, type GraphNodeDef } from "../src/compiler/compile.js";
import { CompiledGraphError, compiledGraphToRuntimeGraph } from "../src/runtime/compiled-graph.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import { GLOBAL_LIMIT_BOUNDS } from "../src/domain/limits.js";
import { defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import type { Capability, CapabilityRegistry } from "../src/runtime/capabilities.js";

function slotNode(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
  return {
    id,
    op: "slot.produce",
    outputType: "number",
    inputTypes: [],
    ...overrides,
  };
}

const limits = {
  maxNodes: 16,
  maxEdges: 32,
  maxFanIn: 4,
  maxFanOut: 4,
  maxLoopIterations: 10,
};

async function validArtifact(): Promise<CompiledGraph> {
  return compileGraph({
    nodes: [
      slotNode("produce"),
      slotNode("consume", {
        op: "slot.consume",
        inputTypes: ["number"],
        staticInputs: [null],
      }),
    ],
    edges: [{ from: "produce", to: "consume", inputIndex: 0 }],
    limits,
    grantedCapabilities: ["slot.produce", "slot.consume"],
  });
}

function expectCompiledGraphError(lower: () => unknown): void {
  try {
    lower();
    expect.fail("expected CompiledGraphError");
  } catch (err) {
    expect(err).toBeInstanceOf(CompiledGraphError);
    if (!(err instanceof CompiledGraphError)) throw err;
  }
}

describe("compiled-graph hardening: hostile and malformed shapes", () => {
  it("refuses a non-array inputPorts value instead of crashing", async () => {
    const compiled = await validArtifact();
    const hostile = { ...compiled, nodes: [...compiled.nodes] } as Record<string, unknown>;
    (hostile["nodes"] as Record<string, unknown>[])[1] = {
      ...(hostile["nodes"] as Record<string, unknown>[])[1]!,
      inputPorts: "consume",
    };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
  });

  it("refuses a null inputPorts value", async () => {
    const compiled = await validArtifact();
    const hostile = { ...compiled, nodes: [...compiled.nodes] } as Record<string, unknown>;
    (hostile["nodes"] as Record<string, unknown>[])[1] = {
      ...(hostile["nodes"] as Record<string, unknown>[])[1]!,
      inputPorts: null,
    };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
  });

  it("refuses a non-array boundedLoops value", async () => {
    const compiled = await validArtifact();
    const hostile = { ...compiled, boundedLoops: 5 } as unknown as CompiledGraph;
    expectCompiledGraphError(() => compiledGraphToRuntimeGraph(hostile));
  });

  it("refuses non-string entries in requiredCapabilities and inputTypes", async () => {
    const compiled = await validArtifact();
    for (const field of ["requiredCapabilities", "inputTypes"]) {
      const hostile = { ...compiled, nodes: [...compiled.nodes] } as Record<string, unknown>;
      (hostile["nodes"] as Record<string, unknown>[])[1] = {
        ...(hostile["nodes"] as Record<string, unknown>[])[1]!,
        [field]: [7],
      };
      expectCompiledGraphError(() =>
        compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
      );
    }
  });

  it("refuses a non-integer slot index and unknown limits keys", async () => {
    const compiled = await validArtifact();
    const badSlot = { ...compiled, edges: [{ from: "produce", to: "consume", inputIndex: "0" }] };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(badSlot as unknown as CompiledGraph),
    );
    const badLimits = { ...compiled, limits: { ...limits, bogusKey: 1 } };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(badLimits as unknown as CompiledGraph),
    );
  });

  it("refuses artifact limits above the documented global bounds", async () => {
    const compiled = await validArtifact();
    for (const key of ["maxNodes", "maxEdges", "maxLoopIterations"] as const) {
      const over = {
        ...compiled,
        limits: {
          ...limits,
          [key]: GLOBAL_LIMIT_BOUNDS[key === "maxNodes" ? "maxUnits" : key] + 1,
        },
      };
      expectCompiledGraphError(() => compiledGraphToRuntimeGraph(over as unknown as CompiledGraph));
    }
  });

  it("still executes valid compileGraph output end to end", async () => {
    const compiled = await validArtifact();
    const produce: Capability = {
      name: "slot.produce",
      version: "1.0.0",
      run() {
        return 7;
      },
    };
    const consume: Capability = {
      name: "slot.consume",
      version: "1.0.0",
      run(input) {
        return input;
      },
    };
    const base = defaultCapabilityRegistry();
    const registry = {
      get: (n: string) =>
        n === produce.name ? produce : n === consume.name ? consume : base.get(n),
      has: (n: string) => [produce.name, consume.name].includes(n) || base.has(n),
    } as CapabilityRegistry;
    const scheduler = new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      policy: { name: "test-policy", decide: () => ({ allowed: true, reason: "allow" }) },
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    expect(result.outputs["produce"]).toBe(7);
    expect(result.outputs["consume"]).toEqual([7]);
  });
});

describe("compiled-graph preflight: oversized, deep and hook-free rejection", () => {
  it("rejects actual node counts over the declared limit without copying them", async () => {
    const compiled = await validArtifact();
    const under = { ...compiled, limits: { ...limits, maxNodes: 1 } };
    expectCompiledGraphError(() => compiledGraphToRuntimeGraph(under as unknown as CompiledGraph));
    try {
      compiledGraphToRuntimeGraph(under as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/has 2 nodes; limits\.maxNodes is 1/);
    }
  });

  it("rejects a billion-slot nodes array before traversing or copying it", async () => {
    const compiled = await validArtifact();
    const hostile = { ...compiled, nodes: [] };
    (hostile as { nodes: unknown[] }).nodes.length = 1_000_000_000;
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
    try {
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/has 1000000000 nodes; limits\.maxNodes is 16/);
    }
  });

  it("rejects edge counts over the global bound even when declared limits are inflated", async () => {
    const compiled = await validArtifact();
    const hostile = {
      ...compiled,
      edges: new Array(60_000),
      limits: { ...limits, maxEdges: 60_000 },
    };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
    try {
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/has 60000 edges, over the global bound 50000/);
    }
  });

  it("rejects deeply nested static input with a bounded error, not a stack overflow", async () => {
    const compiled = await validArtifact();
    let hooks = 0;
    let deep: Record<string, unknown> = {};
    Object.defineProperty(deep, "leaf", {
      enumerable: true,
      get() {
        hooks += 1;
        return "x";
      },
    });
    for (let i = 0; i < 50_000; i++) deep = { n: deep };
    const hostileNode = {
      ...compiled.nodes[1]!,
      staticInputs: [deep],
    };
    const hostile = { ...compiled, nodes: [compiled.nodes[0]!, hostileNode] };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
    try {
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/safe depth bound of 64/);
      expect(err).not.toBeInstanceOf(RangeError);
    }
    expect(hooks).toBe(0);
  });

  it("rejects an enormous nested object over the per-container property bound", async () => {
    const compiled = await validArtifact();
    const huge: Record<string, number> = {};
    for (let i = 0; i < 200_000; i++) huge[`k${i}`] = i;
    const hostileNode = { ...compiled.nodes[1]!, staticInputs: [huge] };
    const hostile = { ...compiled, nodes: [compiled.nodes[0]!, hostileNode] };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
    try {
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/200000 own properties/);
    }
  });

  it("rejects an enormous static array over the per-container property bound", async () => {
    const compiled = await validArtifact();
    const huge = new Array(150_000).fill("money-string");
    const hostileNode = { ...compiled.nodes[1]!, staticInputs: [huge] };
    const hostile = { ...compiled, nodes: [compiled.nodes[0]!, hostileNode] };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph),
    );
    try {
      compiledGraphToRuntimeGraph(hostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/150001 own properties, over/);
    }
  });

  it("rejects hostile content with zero getter or trap executions", async () => {
    const compiled = await validArtifact();
    let getters = 0;
    let traps = 0;
    const accessorNode: Record<string, unknown> = { ...compiled.nodes[1]! };
    Object.defineProperty(accessorNode, "op", {
      enumerable: true,
      get() {
        getters += 1;
        return "money.add";
      },
    });
    const proxiedStatic = new Proxy(
      { v: 1 },
      {
        get(t, k, r) {
          traps += 1;
          return Reflect.get(t, k, r);
        },
      },
    );
    const accessorHostile = {
      ...compiled,
      nodes: [compiled.nodes[0]!, accessorNode],
    };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(accessorHostile as unknown as CompiledGraph),
    );
    const proxyHostile = {
      ...compiled,
      nodes: [{ ...compiled.nodes[1]!, staticInputs: [proxiedStatic] }],
    };
    expectCompiledGraphError(() =>
      compiledGraphToRuntimeGraph(proxyHostile as unknown as CompiledGraph),
    );
    expect(getters).toBe(0);
    expect(traps).toBe(0);
    try {
      compiledGraphToRuntimeGraph(proxyHostile as unknown as CompiledGraph);
      expect.fail("expected CompiledGraphError");
    } catch (err) {
      expect((err as Error).message).toMatch(/contains a Proxy/);
    }
  });
});
