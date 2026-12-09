import { describe, expect, it } from "vitest";
import { compileGraph } from "../src/compiler/compile.js";
import { GLOBAL_LIMIT_BOUNDS } from "../src/domain/limits.js";
import type { CompileInput, GraphNodeDef } from "../src/compiler/compile.js";

function node(id: string): GraphNodeDef {
  return { id, op: "test.op", outputType: "unit", inputTypes: [] };
}

function baseInput(partial: Partial<CompileInput> = {}): CompileInput {
  return {
    nodes: [node("a")],
    edges: [],
    limits: {
      maxNodes: GLOBAL_LIMIT_BOUNDS.maxUnits,
      maxEdges: GLOBAL_LIMIT_BOUNDS.maxEdges,
      maxFanIn: 10,
      maxFanOut: 10,
      maxLoopIterations: GLOBAL_LIMIT_BOUNDS.maxLoopIterations,
    },
    grantedCapabilities: ["test.op"],
    ...partial,
  };
}

describe("compiler limits are bounded by GLOBAL_LIMIT_BOUNDS", () => {
  it("accepts a graph whose declared limits equal the global bounds", async () => {
    await expect(compileGraph(baseInput())).resolves.toBeTruthy();
  });

  it("rejects a declared maxNodes above the global bound", async () => {
    const within = baseInput();
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxNodes: GLOBAL_LIMIT_BOUNDS.maxUnits + 1 },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_NODES" });
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxNodes: GLOBAL_LIMIT_BOUNDS.maxUnits + 1 },
      }),
    ).rejects.toThrow(/exceeds the global bound/);
  });

  it("rejects a declared maxEdges above the global bound", async () => {
    const within = baseInput();
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxEdges: GLOBAL_LIMIT_BOUNDS.maxEdges + 1 },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EDGES" });
  });

  it("rejects a declared maxLoopIterations above the global bound", async () => {
    const within = baseInput();
    await expect(
      compileGraph({
        ...within,
        limits: {
          ...within.limits,
          maxLoopIterations: GLOBAL_LIMIT_BOUNDS.maxLoopIterations + 1,
        },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_LOOP_ITERATIONS" });
  });

  it("rejects an over-bound declaration before processing an empty graph", async () => {
    const within = baseInput({ nodes: [], edges: [] });
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxLoopIterations: GLOBAL_LIMIT_BOUNDS.maxLoopIterations + 1 },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_LOOP_ITERATIONS" });
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxNodes: GLOBAL_LIMIT_BOUNDS.maxUnits + 1 },
      }),
    ).rejects.toMatchObject({ code: "LIMIT_NODES" });
  });

  it("leaves fan limits to the caller: GLOBAL_LIMIT_BOUNDS defines no fan bound", async () => {
    const within = baseInput();
    await expect(
      compileGraph({
        ...within,
        limits: { ...within.limits, maxFanIn: 1_000_000, maxFanOut: 1_000_000 },
      }),
    ).resolves.toBeTruthy();
  });
});

describe("compiler canonical validation rejects lossy structures", () => {
  it("rejects a sparse array in staticInputs instead of skipping its holes", async () => {
    const sparse: unknown[] = new Array(3);
    sparse[0] = "a";
    sparse[2] = "c";
    await expect(
      compileGraph(
        baseInput({
          nodes: [
            {
              id: "a",
              op: "test.op",
              outputType: "unit",
              inputTypes: ["unit"],
              staticInputs: [sparse],
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: "CANONICALIZATION_FAILED" });
    await expect(
      compileGraph(
        baseInput({
          nodes: [
            {
              id: "a",
              op: "test.op",
              outputType: "unit",
              inputTypes: ["unit"],
              staticInputs: [sparse],
            },
          ],
        }),
      ),
    ).rejects.toThrow(/sparse array hole/);
  });

  it("accepts the dense equivalent of the same static input", async () => {
    await expect(
      compileGraph(
        baseInput({
          nodes: [
            {
              id: "a",
              op: "test.op",
              outputType: "unit",
              inputTypes: ["unit"],
              staticInputs: [["a", null, "c"]],
            },
          ],
        }),
      ),
    ).resolves.toBeTruthy();
  });
});
