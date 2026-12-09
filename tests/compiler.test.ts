import { describe, expect, it } from "vitest";
import {
  CompileError,
  compileGraph,
  type CompileInput,
  type GraphNodeDef,
} from "../src/compiler/compile.js";

const limits = {
  maxNodes: 16,
  maxEdges: 32,
  maxFanIn: 4,
  maxFanOut: 4,
  maxLoopIterations: 10,
};

function node(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
  return {
    id,
    op: "money.add",
    outputType: "money",
    inputTypes: ["money", "money"],
    ...overrides,
  };
}

function baseInput(partial: Partial<CompileInput>): CompileInput {
  return {
    nodes: [],
    edges: [],
    limits,
    grantedCapabilities: ["money.add", "money.subtract"],
    ...partial,
  };
}

describe("compiler", () => {
  it("compiles an acyclic graph into a deterministic topological order", async () => {
    const result = await compileGraph(
      baseInput({
        nodes: [node("b"), node("a"), node("c", { inputTypes: ["money", "money"] })],
        edges: [
          { from: "b", to: "c", inputIndex: 0 },
          { from: "a", to: "c", inputIndex: 1 },
        ],
      }),
    );
    // c depends on a and b; a sorts before b among the ready set.
    expect(result.nodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(result.nodes.map((n) => n.order)).toEqual([0, 1, 2]);
    expect(result.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("rejects a cycle outside any bounded loop", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          edges: [
            { from: "a", to: "b", inputIndex: 0 },
            { from: "b", to: "a", inputIndex: 0 },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "CompileError", code: "CYCLE_DETECTED" });
  });

  it("compiles an acyclic loop body and enforces the iteration cap", async () => {
    const input = baseInput({
      nodes: [node("iter"), node("cond")],
      edges: [{ from: "iter", to: "cond", inputIndex: 0 }],
      boundedLoops: [{ bodyNodeIds: ["iter", "cond"], maxIterations: 5, conditionNodeId: "cond" }],
    });
    await expect(compileGraph(input)).resolves.toBeTruthy();

    await expect(
      compileGraph({
        ...input,
        boundedLoops: [
          { bodyNodeIds: ["iter", "cond"], maxIterations: 11, conditionNodeId: "cond" },
        ],
      }),
    ).rejects.toMatchObject({ code: "BOUNDED_LOOP_MALFORMED" });
  });

  it("rejects an ambiguous internal cycle instead of deleting internal edges", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("s1"), node("s2"), node("cond")],
          edges: [
            { from: "s1", to: "s2", inputIndex: 0 },
            { from: "s2", to: "s1", inputIndex: 0 },
            { from: "s1", to: "cond", inputIndex: 0 },
          ],
          boundedLoops: [
            { bodyNodeIds: ["s1", "s2", "cond"], maxIterations: 3, conditionNodeId: "cond" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_LOOP_CYCLE" });
  });

  it("orders loop bodies internally by topological order, not declaration order", async () => {
    const result = await compileGraph(
      baseInput({
        nodes: [node("cond"), node("s2"), node("s1"), node("aaa")],
        edges: [
          { from: "aaa", to: "s1", inputIndex: 0 },
          { from: "s1", to: "s2", inputIndex: 0 },
          { from: "s2", to: "cond", inputIndex: 0 },
        ],
        boundedLoops: [
          { bodyNodeIds: ["s2", "cond", "s1"], maxIterations: 3, conditionNodeId: "cond" },
        ],
      }),
    );
    // "aaa" precedes the loop supernode; inside the loop s1 -> s2 -> cond
    // regardless of the declared body order.
    expect(result.nodes.map((n) => n.id)).toEqual(["aaa", "s1", "s2", "cond"]);
    expect(result.nodes.map((n) => n.order)).toEqual([0, 1, 2, 3]);
  });

  it("rejects a cycle that crosses a loop boundary", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("in-loop"), node("outside")],
          edges: [
            { from: "in-loop", to: "outside", inputIndex: 0 },
            { from: "outside", to: "in-loop", inputIndex: 0 },
          ],
          boundedLoops: [
            { bodyNodeIds: ["in-loop"], maxIterations: 3, conditionNodeId: "in-loop" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });
  });

  it("rejects graphs over resource limits", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          limits: { ...limits, maxNodes: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_NODES" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          edges: [
            { from: "a", to: "b", inputIndex: 0 },
            { from: "b", to: "a", inputIndex: 0 },
          ],
          limits: { ...limits, maxEdges: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EDGES" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { inputTypes: ["money", "money"] }), node("b"), node("c"), node("d")],
          edges: [
            { from: "b", to: "a", inputIndex: 0 },
            { from: "c", to: "a", inputIndex: 1 },
          ],
          limits: { ...limits, maxFanIn: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_FAN_IN" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b"), node("c")],
          edges: [
            { from: "a", to: "b", inputIndex: 0 },
            { from: "a", to: "c", inputIndex: 0 },
          ],
          limits: { ...limits, maxFanOut: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_FAN_OUT" });
  });

  it("rejects unknown references, type mismatches and ungranted capabilities", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a")],
          edges: [{ from: "a", to: "ghost", inputIndex: 0 }],
        }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_REFERENCE" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { outputType: "string" }), node("b", { inputTypes: ["money"] })],
          edges: [{ from: "a", to: "b", inputIndex: 0 }],
        }),
      ),
    ).rejects.toMatchObject({ code: "TYPE_MISMATCH" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { op: "money.subtract" }), node("b", { op: "ledger.append" })],
        }),
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_NOT_GRANTED" });
  });

  it("rejects malformed bounded loops and duplicate ids with typed errors", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a")],
          boundedLoops: [{ bodyNodeIds: [], maxIterations: 1, conditionNodeId: "a" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "BOUNDED_LOOP_MALFORMED" });

    try {
      await compileGraph(baseInput({ nodes: [node("a"), node("a")] }));
      expect.unreachable("compileGraph should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(CompileError);
      expect((err as CompileError).code).toBe("DUPLICATE_NODE_ID");
    }
  });

  it("rejects overlapping loop bodies, repeated body nodes and noninteger iterations", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b"), node("c")],
          boundedLoops: [
            { bodyNodeIds: ["a", "b"], maxIterations: 2, conditionNodeId: "a" },
            { bodyNodeIds: ["b", "c"], maxIterations: 2, conditionNodeId: "c" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "BOUNDED_LOOP_OVERLAP" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a")],
          boundedLoops: [{ bodyNodeIds: ["a", "a"], maxIterations: 2, conditionNodeId: "a" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "BOUNDED_LOOP_MALFORMED" });

    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          boundedLoops: [{ bodyNodeIds: ["a", "b"], maxIterations: 2.5, conditionNodeId: "a" }],
        }),
      ),
    ).rejects.toMatchObject({ code: "BOUNDED_LOOP_MALFORMED" });
  });

  it("still rejects a cycle formed only by edges between two different loops", async () => {
    // Under a flat loop-body set, the cross-loop edge b1->a1 would be treated
    // as loop-internal and the a1->b1->a1 cycle would compile unsoundly.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a1"), node("a2"), node("b1"), node("b2")],
          edges: [
            { from: "a1", to: "a2", inputIndex: 0 },
            { from: "a2", to: "a1", inputIndex: 0 },
            { from: "b1", to: "b2", inputIndex: 0 },
            { from: "b2", to: "b1", inputIndex: 1 },
            { from: "a1", to: "b1", inputIndex: 0 },
            { from: "b1", to: "a1", inputIndex: 1 },
          ],
          boundedLoops: [
            { bodyNodeIds: ["a1", "a2"], maxIterations: 3, conditionNodeId: "a1" },
            { bodyNodeIds: ["b1", "b2"], maxIterations: 3, conditionNodeId: "b1" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });
  });

  it("rejects an inputIndex that is not a finite non-negative safe integer", async () => {
    const badIndices: number[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      0.5,
      2 ** 53, // first unsafe integer
    ];
    for (const inputIndex of badIndices) {
      await expect(
        compileGraph(
          baseInput({
            nodes: [node("a"), node("c", { inputTypes: ["money", "money"] })],
            edges: [{ from: "a", to: "c", inputIndex }],
          }),
        ),
      ).rejects.toMatchObject({ name: "CompileError", code: "EDGE_INPUT_INDEX_OUT_OF_RANGE" });
    }
    // Guard against false positives: in-range slots (including the last one)
    // must still compile.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("c", { inputTypes: ["money", "money"] })],
          edges: [{ from: "a", to: "c", inputIndex: 1 }],
        }),
      ),
    ).resolves.toBeTruthy();
  });

  it("rejects two producers feeding the same consumer input slot", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b"), node("c", { inputTypes: ["money", "money"] })],
          edges: [
            { from: "a", to: "c", inputIndex: 0 },
            { from: "b", to: "c", inputIndex: 0 },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "CompileError", code: "DUPLICATE_INPUT_PRODUCER" });

    // The same producer feeding two distinct slots of one consumer is fine.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("c", { inputTypes: ["money", "money"] })],
          edges: [
            { from: "a", to: "c", inputIndex: 0 },
            { from: "a", to: "c", inputIndex: 1 },
          ],
        }),
      ),
    ).resolves.toBeTruthy();
  });

  it("rejects non-integer, negative, non-finite and unsafe limits before comparing them", async () => {
    const badLimitCases: Array<{
      limits: Partial<typeof limits> & Record<string, unknown>;
      code: string;
    }> = [
      { limits: { maxNodes: 1.5 }, code: "LIMIT_NODES" },
      { limits: { maxNodes: -1 }, code: "LIMIT_NODES" },
      { limits: { maxNodes: Number.NaN }, code: "LIMIT_NODES" },
      { limits: { maxNodes: Number.POSITIVE_INFINITY }, code: "LIMIT_NODES" },
      { limits: { maxEdges: 2.5 }, code: "LIMIT_EDGES" },
      { limits: { maxEdges: -3 }, code: "LIMIT_EDGES" },
      { limits: { maxEdges: Number.NaN }, code: "LIMIT_EDGES" },
      { limits: { maxFanIn: 1.5 }, code: "LIMIT_FAN_IN" },
      { limits: { maxFanIn: -1 }, code: "LIMIT_FAN_IN" },
      { limits: { maxFanOut: 2.5 }, code: "LIMIT_FAN_OUT" },
      { limits: { maxFanOut: -1 }, code: "LIMIT_FAN_OUT" },
      { limits: { maxLoopIterations: 0 }, code: "LIMIT_LOOP_ITERATIONS" },
      { limits: { maxLoopIterations: -2 }, code: "LIMIT_LOOP_ITERATIONS" },
      { limits: { maxLoopIterations: 1.5 }, code: "LIMIT_LOOP_ITERATIONS" },
      { limits: { maxLoopIterations: Number.POSITIVE_INFINITY }, code: "LIMIT_LOOP_ITERATIONS" },
    ];
    for (const bad of badLimitCases) {
      const merged = { ...limits, ...bad.limits } as typeof limits;
      await expect(
        compileGraph(baseInput({ nodes: [node("a")], limits: merged })),
      ).rejects.toMatchObject({ name: "CompileError", code: bad.code });
    }
  });

  it("rejects static inputs that cannot survive canonical JSON", async () => {
    const cases: unknown[] = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1n,
      Symbol("s"),
      () => 1,
      new Map([["a", 1]]),
      new Set([1]),
      new Date(0),
      { nested: { bad: undefined } },
      { list: [1, undefined] },
    ];
    for (const bad of cases) {
      const staticInputs = [bad] as unknown[];
      await expect(
        compileGraph(
          baseInput({
            nodes: [node("a", { staticInputs })],
          }),
        ),
      ).rejects.toMatchObject({ name: "CompileError", code: "CANONICALIZATION_FAILED" });
    }
    // A deeply nested valid structure still compiles.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { staticInputs: [{ ok: [1, { deep: null }, "x"] }] })],
        }),
      ),
    ).resolves.toBeTruthy();
  });

  it("retains a plain-node self-edge and rejects it as a cycle", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          edges: [{ from: "a", to: "a", inputIndex: 0 }],
        }),
      ),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });
  });

  it("separates knownCapabilities from grantedCapabilities and fails before grant checks", async () => {
    // Backward compatibility: omitting knownCapabilities treats the granted
    // set as known; an ungranted-but-presented op is CAPABILITY_NOT_GRANTED.
    await expect(
      compileGraph(baseInput({ nodes: [node("a", { op: "model.invoke" })] })),
    ).rejects.toMatchObject({ code: "CAPABILITY_NOT_GRANTED" });
    // Supplied known set: an op absent from it is UNKNOWN_CAPABILITY even
    // when it would be granted, and a known-but-ungranted op is not.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { op: "model.invoke" })],
          knownCapabilities: ["model.invoke", "money.add"],
        }),
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_NOT_GRANTED" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { op: "model.invoke" })],
          grantedCapabilities: ["model.invoke", "money.add"],
          knownCapabilities: ["money.add"],
        }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_CAPABILITY" });
    // A known-but-ungranted required capability is UNKNOWN_CAPABILITY too.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { requiredCapabilities: ["model.invoke"] })],
          grantedCapabilities: ["money.add", "model.invoke"],
          knownCapabilities: ["money.add"],
        }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_CAPABILITY" });
    // A known and granted set compiles.
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a")],
          knownCapabilities: ["money.add", "money.subtract"],
        }),
      ),
    ).resolves.toBeTruthy();
  });

  it("deep-clones and freezes compiled output and static inputs", async () => {
    const staticInputs = [{ amount: 1 }];
    const result = await compileGraph(baseInput({ nodes: [node("a", { staticInputs })] }));
    expect(() => {
      (result.nodes[0]!.staticInputs[0] as { amount: number }).amount = 2;
    }).toThrow();
    // Caller-side mutation of the input must not leak into the artifact.
    staticInputs[0]!.amount = 3;
    expect((result.nodes[0]!.staticInputs[0] as { amount: number }).amount).toBe(1);
    expect(() => {
      (result.nodes as unknown[]).push({});
    }).toThrow();
    expect(() => {
      (result.edges as unknown[]).push({});
    }).toThrow();
    expect(() => {
      (result.boundedLoops as unknown[]).push({});
    }).toThrow();
  });

  it("isolates the artifact from caller mutations of every input", async () => {
    const input = baseInput({
      nodes: [node("a", { staticInputs: [{ amount: 1 }] }), node("b"), node("c")],
      edges: [
        { from: "a", to: "b", inputIndex: 0 },
        { from: "b", to: "c", inputIndex: 0 },
      ],
      boundedLoops: [{ bodyNodeIds: ["a", "b"], maxIterations: 2, conditionNodeId: "b" }],
      limits: { ...limits },
    });
    const result = await compileGraph(input);

    // Mutate every caller-owned structure after compilation.
    (input.nodes[0]!.staticInputs![0] as { amount: number }).amount = 999;
    input.nodes[0]!.op = "money.subtract";
    input.edges[0]!.from = "c";
    input.boundedLoops![0]!.maxIterations = 99;
    input.limits.maxNodes = 0;

    expect((result.nodes[0]!.staticInputs[0] as { amount: number }).amount).toBe(1);
    expect(result.nodes[0]!.op).toBe("money.add");
    expect(result.edges[0]!.from).toBe("a");
    expect(result.boundedLoops[0]!.maxIterations).toBe(2);
    expect(result.limits.maxNodes).toBe(16);
  });

  it("deep-freezes the returned artifact including contentHash", async () => {
    const result = await compileGraph(baseInput({ nodes: [node("a")] }));
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.nodes)).toBe(true);
    expect(Object.isFrozen(result.edges)).toBe(true);
    expect(Object.isFrozen(result.boundedLoops)).toBe(true);
    expect(Object.isFrozen(result.limits)).toBe(true);
    expect(Object.isFrozen(result.nodes[0])).toBe(true);
    expect(Object.isFrozen(result.nodes[0]!.staticInputs)).toBe(true);

    const desc = Object.getOwnPropertyDescriptor(result, "contentHash");
    expect(desc?.writable).toBe(false);
    expect(desc?.configurable).toBe(false);
    expect(() => {
      (result as { contentHash: string }).contentHash = "sha256:tampered";
    }).toThrow();
    expect(() => {
      (result.nodes[0] as { op: string }).op = "money.subtract";
    }).toThrow();
    expect(result.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("treats an omitted inputIndex as a dependency-only edge: order, no slot, no type check", async () => {
    // Type mismatch on a dependency-only edge is not a compile error: no
    // slot is fed, so no slot or type check applies.
    const result = await compileGraph(
      baseInput({
        nodes: [
          node("producer", { outputType: "string" }),
          node("consumer", { inputTypes: ["money", "money"], staticInputs: ["1", "2"] }),
        ],
        edges: [{ from: "producer", to: "consumer" }],
      }),
    );
    expect(result.nodes.map((n) => n.id)).toEqual(["producer", "consumer"]);
    // The artifact carries the edge without an inputIndex key.
    expect(result.edges).toEqual([{ from: "producer", to: "consumer" }]);
  });

  it("counts dependency-only edges toward fan-in/fan-out limits", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b"), node("c")],
          edges: [
            { from: "a", to: "b" },
            { from: "a", to: "c" },
          ],
          limits: { ...limits, maxFanOut: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_FAN_OUT" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b"), node("c")],
          edges: [
            { from: "a", to: "c" },
            { from: "b", to: "c" },
          ],
          limits: { ...limits, maxFanIn: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_FAN_IN" });
  });

  it("detects a cycle carried entirely by dependency-only edges", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a"), node("b")],
          edges: [
            { from: "a", to: "b" },
            { from: "b", to: "a" },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "CompileError", code: "CYCLE_DETECTED" });
  });

  it("retains a dependency-only condition re-entry edge inside a loop as iteration feedback", async () => {
    // A persisted loop legitimately declares condition -> body (unnamed) as
    // its continue signal; it must not be reported as an internal cycle.
    const result = await compileGraph(
      baseInput({
        nodes: [node("iter", { staticInputs: ["1"] }), node("cond")],
        edges: [
          { from: "iter", to: "cond", inputIndex: 0 },
          { from: "cond", to: "iter" },
        ],
        boundedLoops: [
          { bodyNodeIds: ["iter", "cond"], maxIterations: 5, conditionNodeId: "cond" },
        ],
      }),
    );
    expect(result.nodes.map((n) => n.id)).toEqual(["iter", "cond"]);
    expect(result.edges).toEqual([
      { from: "cond", to: "iter" },
      { from: "iter", to: "cond", inputIndex: 0 },
    ]);
  });

  it("orders a control-prerequisite chain by dependency-only edges", async () => {
    const result = await compileGraph(
      baseInput({
        nodes: [node("late"), node("early")],
        edges: [{ from: "early", to: "late" }],
      }),
    );
    expect(result.nodes.map((n) => n.id)).toEqual(["early", "late"]);
    expect(result.nodes[1]!.order).toBe(1);
  });

  it("carries a valid inputPorts slot-to-port mapping on compiled nodes", async () => {
    const result = await compileGraph(
      baseInput({
        nodes: [node("a", { inputTypes: ["money", "money"], inputPorts: ["a", "b"] })],
      }),
    );
    expect(result.nodes[0]!.inputPorts).toEqual(["a", "b"]);
  });

  it("rejects inputPorts that do not match the input slots", async () => {
    await expect(
      compileGraph(baseInput({ nodes: [node("a", { inputPorts: ["a"] })] })),
    ).rejects.toThrow(/INPUT_PORTS_INVALID/);
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("a", { inputTypes: ["money", "money"], inputPorts: ["x", "x"] })],
        }),
      ),
    ).rejects.toThrow(/INPUT_PORTS_INVALID/);
  });

  it("rejects a condition self edge instead of excusing it as iteration feedback", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("iter", { staticInputs: ["1"] }), node("cond")],
          edges: [
            { from: "iter", to: "cond", inputIndex: 0 },
            { from: "cond", to: "cond" },
          ],
          boundedLoops: [
            { bodyNodeIds: ["iter", "cond"], maxIterations: 5, conditionNodeId: "cond" },
          ],
        }),
      ),
    ).rejects.toThrow(/AMBIGUOUS_LOOP_CYCLE/);
  });

  it("rejects multiple dependency-only feedback edges out of a condition node", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [node("iter", { staticInputs: ["1"] }), node("iter2"), node("cond")],
          edges: [
            { from: "iter", to: "cond", inputIndex: 0 },
            { from: "cond", to: "iter" },
            { from: "cond", to: "iter2" },
          ],
          boundedLoops: [
            {
              bodyNodeIds: ["iter", "iter2", "cond"],
              maxIterations: 5,
              conditionNodeId: "cond",
            },
          ],
        }),
      ),
    ).rejects.toThrow(/AMBIGUOUS_LOOP_CYCLE.*feedback edges/s);
  });
});
