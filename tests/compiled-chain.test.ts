import { describe, expect, it } from "vitest";
import {
  compileGraph,
  type CompiledGraph,
  type CompileInput,
  type GraphNodeDef,
} from "../src/compiler/compile.js";
import { CompiledGraphError, compiledGraphToRuntimeGraph } from "../src/runtime/compiled-graph.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import {
  defaultCapabilityRegistry,
  type Capability,
  type CapabilityRegistry,
} from "../src/runtime/capabilities.js";
import { artifactContentHash } from "../src/artifacts/hashes.js";

const limits = {
  maxNodes: 16,
  maxEdges: 32,
  maxFanIn: 4,
  maxFanOut: 4,
  maxLoopIterations: 10,
};

function node(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
  return { id, op: "test.op", outputType: "unit", inputTypes: [], ...overrides };
}

function baseInput(partial: Partial<CompileInput> = {}): CompileInput {
  return {
    nodes: [node("a")],
    edges: [],
    limits,
    grantedCapabilities: ["test.op", "test.custom", "money.add", "money.subtract"],
    ...partial,
  };
}

const allowAllPolicy = {
  name: "test-policy",
  decide: () => ({ allowed: true, reason: "allow" }),
} as const;

/** Re-stamps a tampered artifact (unfrozen first) so shape-level failures
 * can be isolated from hash failures. */
function restamp(tampered: CompiledGraph): CompiledGraph {
  const mutable = structuredClone(tampered) as CompiledGraph;
  return { ...mutable, contentHash: artifactContentHash(mutable) } as CompiledGraph;
}

describe("compiled built-in chains: deterministic output selection", () => {
  it("executes a compiler-valid chain of built-in money capabilities", async () => {
    const compiled = await compileGraph(
      baseInput({
        graphPermissions: ["capability:money"],
        nodes: [
          node("add", {
            op: "money.add",
            outputType: "money",
            inputTypes: ["money", "money"],
            inputPorts: ["a", "b"],
            staticInputs: ["1.00", "2.50"],
            outputs: ["sum"],
          }),
          node("sub", {
            op: "money.subtract",
            outputType: "money",
            inputTypes: ["money", "money"],
            inputPorts: ["a", "b"],
            staticInputs: [null, "0.25"],
            outputs: ["difference"],
          }),
        ],
        edges: [{ from: "add", to: "sub", inputIndex: 0, fromOutput: "sum" }],
      }),
    );
    const scheduler = new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: allowAllPolicy,
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status, result.detail).toBe("completed");
    // money.add received its named inputs and produced {sum: "3.5"};
    // money.subtract consumed the SUM field of that envelope, not the
    // envelope itself, so it computes 3.50 - 0.25.
    expect(result.outputs["add"]).toEqual({ sum: "3.5" });
    expect(result.outputs["sub"]).toEqual({ difference: "3.25" });
  });

  it("selects a producer's sole declared output without an explicit fromOutput", async () => {
    const compiled = await compileGraph(
      baseInput({
        graphPermissions: ["capability:money"],
        nodes: [
          node("add", {
            op: "money.add",
            outputType: "money",
            inputTypes: ["money", "money"],
            inputPorts: ["a", "b"],
            staticInputs: ["1.00", "2.50"],
            outputs: ["sum"],
          }),
          node("sub", {
            op: "money.subtract",
            outputType: "money",
            inputTypes: ["money", "money"],
            inputPorts: ["a", "b"],
            staticInputs: [null, "1.00"],
            outputs: ["difference"],
          }),
        ],
        edges: [{ from: "add", to: "sub", inputIndex: 0 }],
      }),
    );
    const scheduler = new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: allowAllPolicy,
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status, result.detail).toBe("completed");
    expect(result.outputs["sub"]).toEqual({ difference: "2.5" });
  });

  it("passes a custom producer's whole envelope when it declares no outputs", async () => {
    const seen: unknown[] = [];
    const custom: Capability = {
      name: "test.op",
      version: "1.0.0",
      run(input) {
        seen.push(input);
        return "custom-envelope";
      },
    };
    const money = defaultCapabilityRegistry();
    const registry = {
      get: (n: string) => (n === custom.name ? custom : money.get(n)),
      has: (n: string) => n === custom.name || money.has(n),
    } as CapabilityRegistry;
    const compiled = await compileGraph(
      baseInput({
        nodes: [
          node("p", { op: "test.op", outputType: "unit" }),
          node("c", { inputTypes: ["unit"] }),
        ],
        edges: [{ from: "p", to: "c", inputIndex: 0 }],
      }),
    );
    const scheduler = new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      policy: allowAllPolicy,
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    // The producer's raw envelope reaches the consumer's single slot;
    // seen[0] is the producer's own (empty) input.
    expect(seen[1]).toEqual(["custom-envelope"]);
  });

  it("rejects output selections that do not match the producer's declared outputs", async () => {
    const producer = node("p", { outputs: ["sum", "rest"] });
    const consumer = node("c", { inputTypes: ["unit"] });
    await expect(
      compileGraph(
        baseInput({
          nodes: [producer, consumer],
          edges: [{ from: "p", to: "c", inputIndex: 0, fromOutput: "bogus" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_OUTPUT_FIELD" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("p2", { outputs: ["sum", "rest"] }), node("c2", { inputTypes: ["unit"] })],
          edges: [{ from: "p2", to: "c2", inputIndex: 0 }],
        }),
      ),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_OUTPUT" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("p3"), node("c3", { inputTypes: ["unit"] })],
          edges: [
            { from: "p3", to: "c3" },
            { from: "p3", to: "c3", fromOutput: "sum" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "OUTPUT_SELECT_INVALID" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("p4"), node("c4", { inputTypes: ["unit"] })],
          edges: [{ from: "p4", to: "c4", inputIndex: 0, fromOutput: "sum" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_OUTPUT_FIELD" });
  });
});

describe("compiled lowering fails closed", () => {
  it("enforces actual node, edge and fan limits during lowering", async () => {
    const base = await compileGraph(
      baseInput({
        nodes: [node("p"), node("c", { inputTypes: ["unit"] })],
        edges: [{ from: "p", to: "c", inputIndex: 0 }],
      }),
    );
    expect(() =>
      compiledGraphToRuntimeGraph(restamp({ ...base, limits: { ...limits, maxNodes: 1 } })),
    ).toThrow(/nodes; limits\.maxNodes/);
    expect(() =>
      compiledGraphToRuntimeGraph(restamp({ ...base, limits: { ...limits, maxEdges: 0 } })),
    ).toThrow(/edges; limits\.maxEdges/);

    const fan = await compileGraph(
      baseInput({
        nodes: [node("p1"), node("p2"), node("c", { inputTypes: ["unit", "unit"] })],
        edges: [
          { from: "p1", to: "c", inputIndex: 0 },
          { from: "p2", to: "c", inputIndex: 1 },
        ],
      }),
    );
    expect(() =>
      compiledGraphToRuntimeGraph(restamp({ ...fan, limits: { ...limits, maxFanIn: 1 } })),
    ).toThrow(/fan-in 2; limit is 1/);
    const fanOut = await compileGraph(
      baseInput({
        nodes: [
          node("p"),
          node("c1", { inputTypes: ["unit"] }),
          node("c2", { inputTypes: ["unit"] }),
        ],
        edges: [
          { from: "p", to: "c1", inputIndex: 0 },
          { from: "p", to: "c2", inputIndex: 0 },
        ],
      }),
    );
    expect(() =>
      compiledGraphToRuntimeGraph(restamp({ ...fanOut, limits: { ...limits, maxFanOut: 1 } })),
    ).toThrow(/fan-out 2; limit is 1/);
  });

  it("fails closed on a hostile artifact without executing any getter or trap", async () => {
    const base = await compileGraph(
      baseInput({
        nodes: [node("p"), node("c", { inputTypes: ["unit"] })],
        edges: [{ from: "p", to: "c", inputIndex: 0 }],
      }),
    );
    // An accessor on a node field: the artifact is rejected through the
    // descriptor-safe snapshot and the getter never runs.
    let getterCalls = 0;
    const hostileNode: Record<string, unknown> = { ...base.nodes[0] };
    Object.defineProperty(hostileNode, "op", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "money.add";
      },
    });
    const hostile = { ...base, nodes: [hostileNode, base.nodes[1]] } as unknown as CompiledGraph;
    expect(() => compiledGraphToRuntimeGraph(hostile)).toThrow(CompiledGraphError);
    expect(getterCalls).toBe(0);
    const scheduler = new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: allowAllPolicy,
    });
    const viaRun = await scheduler.runCompiled(hostile);
    expect(viaRun.status).toBe("failed");

    // A Proxy artifact: the brand check refuses it before any trap fires.
    let traps = 0;
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(t, k, r) {
        traps += 1;
        return Reflect.get(t, k, r);
      },
      getPrototypeOf() {
        traps += 1;
        return Object.prototype;
      },
      ownKeys() {
        traps += 1;
        return Reflect.ownKeys({});
      },
      getOwnPropertyDescriptor(t, k) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    };
    const proxy = new Proxy({ ...base }, handler) as unknown as CompiledGraph;
    expect(() => compiledGraphToRuntimeGraph(proxy)).toThrow(CompiledGraphError);
    expect(traps).toBe(0);
  });
});

describe("named input construction", () => {
  it("builds named inputs as a null-prototype record safe for __proto__ and constructor ports", async () => {
    const seen: unknown[] = [];
    const custom: Capability = {
      name: "test.op",
      version: "1.0.0",
      run(input) {
        seen.push(input);
        return "ok";
      },
    };
    const money = defaultCapabilityRegistry();
    const registry = {
      get: (n: string) => (n === custom.name ? custom : money.get(n)),
      has: (n: string) => n === custom.name || money.has(n),
    } as CapabilityRegistry;
    const compiled = await compileGraph(
      baseInput({
        nodes: [
          node("n", {
            inputTypes: ["unit", "unit"],
            inputPorts: ["__proto__", "constructor"],
            staticInputs: ["x", "y"],
          }),
        ],
      }),
    );
    const scheduler = new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    const received = seen[0] as Record<string, unknown>;
    // No prototype injection: the hostile port names are ordinary own
    // properties on a null-prototype record.
    expect(Object.getPrototypeOf(received)).toBe(null);
    expect(Object.getOwnPropertyDescriptor(received, "__proto__")?.value).toBe("x");
    expect(Object.getOwnPropertyDescriptor(received, "constructor")?.value).toBe("y");
  });
});

describe("compiler pre-validates runtime shape rules", () => {
  it("rejects staticInputs longer than inputTypes", async () => {
    await expect(
      compileGraph(baseInput({ nodes: [node("a", { staticInputs: ["1", "2", "3"] })] })),
    ).rejects.toMatchObject({ code: "STATIC_INPUT_OVERFLOW" });
  });

  it("rejects malformed outputs declarations", async () => {
    for (const outputs of [[], ["x", "x"], [42], [""]]) {
      await expect(
        compileGraph(baseInput({ nodes: [node("a", { outputs: outputs as never })] })),
      ).rejects.toMatchObject({ code: "OUTPUT_SELECT_INVALID" });
    }
  });
});
