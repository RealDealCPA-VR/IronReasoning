import { describe, expect, it } from "vitest";
import { validateArtifacts } from "../src/artifacts/semantic-validator.js";
import type {
  PersistedGraph,
  PersistedGraphEdge,
  PersistedGraphNode,
  PersistedReasoningUnit,
} from "../src/domain/persisted.js";

function unit(
  id: string,
  kind: PersistedReasoningUnit["kind"] = "deterministic",
  outputs: PersistedReasoningUnit["outputs"] = [],
): PersistedReasoningUnit {
  const base = {
    id,
    version: "1.0.0",
    name: id,
    kind,
    inputs: [],
    outputs,
    limits: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
  };
  return {
    ...base,
    schemaVersion: "1.0.0",
    provenance: { origin: "authored", recordedAt: "2026-12-06T00:00:00Z" },
    owner: { name: "t" },
    scope: "portable",
    dependencies: [],
    assumptions: ["test fixture"],
    evidenceFreshness: { maxAgeSeconds: 0, onStale: "block" },
    uncertaintyPolicy: { mode: "deterministic-exact", minConfidence: 1 },
    allowedTools: [],
    sideEffects: { classification: "none", approvalRequired: false },
    testReferences: [{ id: "t", kind: "fixture" }],
    lifecycle: {
      state: "draft",
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    },
    performance: [],
    contentHash: "sha256:" + "0".repeat(64),
  } as PersistedReasoningUnit;
}

const exitUnit = (id: string): PersistedReasoningUnit =>
  unit(id, "deterministic", [{ name: "continue", type: "boolean", required: false }]);

function node(
  nodeId: string,
  unitId: string,
  extra: Partial<PersistedGraphNode> = {},
): PersistedGraphNode {
  return { nodeId, unitId, unitVersion: "1.0.0", ...extra };
}

function bundle(
  nodes: PersistedGraphNode[],
  edges: PersistedGraphEdge[],
  units: PersistedReasoningUnit[],
): { graph: PersistedGraph; units: PersistedReasoningUnit[] } {
  const graph: PersistedGraph = {
    id: "cycle-fixture",
    version: "1.0.0",
    name: "cycle-fixture",
    goal: "test",
    units: nodes,
    edges,
    limits: { maxTotalSteps: 10, maxTotalTokens: 10, maxWallClockMs: 1_000, maxEvidenceRefs: 10 },
    globalInvariants: ["test"],
    requiredDeliverables: [{ name: "x" }],
    acceptanceTests: [{ id: "t", kind: "fixture" }],
    authorizationBoundaries: {
      client: { scope: "client-agnostic" },
      folder: { scope: "workspace" },
      network: "local-only",
    },
    permissions: [],
    verification: { required: true },
    lifecycle: {
      state: "draft",
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    },
    contentHash: "sha256:" + "1".repeat(64),
  };
  return { graph, units };
}

function codes(issues: readonly { code: string; message: string }[]): string[] {
  return issues.map((i) => i.code);
}

describe("dependency cycles across all edge kinds", () => {
  it("reports a data-edge cycle between plain nodes", async () => {
    const b = bundle(
      [node("a", "u-a"), node("b", "u-b")],
      [
        { from: "a", to: "b", fromPort: "out", toPort: "x", kind: "data" },
        { from: "b", to: "a", fromPort: "out", toPort: "x", kind: "data" },
      ],
      [unit("u-a"), unit("u-b")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
    expect(issues.some((i) => i.message.includes("outside any declared bounded loop"))).toBe(true);
  });

  it("reports a control-edge cycle, which the compiler adapter drops", async () => {
    const b = bundle(
      [node("a", "u-a"), node("b", "u-b")],
      [
        { from: "a", to: "b", kind: "control" },
        { from: "b", to: "a", kind: "control" },
      ],
      [unit("u-a"), unit("u-b")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("reports a cycle carried by unnamed evidence edges", async () => {
    const b = bundle(
      [node("a", "u-a"), node("b", "u-b")],
      [
        { from: "a", to: "b", kind: "evidence" },
        { from: "b", to: "a", kind: "evidence" },
      ],
      [unit("u-a"), unit("u-b")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("reports a self edge", async () => {
    const b = bundle(
      [node("a", "u-a")],
      [{ from: "a", to: "a", fromPort: "out", toPort: "x", kind: "data" }],
      [unit("u-a")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
    expect(issues.some((i) => i.message.includes("depends on itself"))).toBe(true);
  });

  it("reports a cycle that reaches outside the bounded loop's structure", async () => {
    const b = bundle(
      [
        node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }),
        node("exit", "u-exit"),
        node("a", "u-a"),
      ],
      [
        { from: "loop", to: "exit", kind: "control" },
        { from: "exit", to: "loop", kind: "control" },
        { from: "a", to: "exit", fromPort: "out", toPort: "x", kind: "data" },
        { from: "exit", to: "a", fromPort: "out", toPort: "x", kind: "data" },
      ],
      [unit("u-loop", "bounded-loop"), exitUnit("u-exit"), unit("u-a")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
    expect(issues.some((i) => i.message.includes("outside any declared bounded loop"))).toBe(true);
  });

  it("reports a cycle spanning multiple bounded loops", async () => {
    const b = bundle(
      [
        node("loopA", "u-loop-a", { isBoundedLoop: true, maxIterations: 5 }),
        node("exitA", "u-exit-a"),
        node("loopB", "u-loop-b", { isBoundedLoop: true, maxIterations: 5 }),
        node("exitB", "u-exit-b"),
      ],
      [
        { from: "loopA", to: "exitA", kind: "control" },
        { from: "exitA", to: "loopA", kind: "control" },
        { from: "loopB", to: "exitB", kind: "control" },
        { from: "exitB", to: "loopB", kind: "control" },
        { from: "exitA", to: "loopB", kind: "control" },
        { from: "exitB", to: "loopA", kind: "control" },
      ],
      [
        unit("u-loop-a", "bounded-loop"),
        exitUnit("u-exit-a"),
        unit("u-loop-b", "bounded-loop"),
        exitUnit("u-exit-b"),
      ],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
    expect(issues.some((i) => i.message.includes("spans multiple bounded loops"))).toBe(true);
  });
});

describe("cycles permitted inside a declared bounded loop", () => {
  it("does not report the loop's own feedback cycle", async () => {
    const b = bundle(
      [
        node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }),
        node("body", "u-body"),
        node("exit", "u-exit"),
      ],
      [
        { from: "loop", to: "body", kind: "data" },
        { from: "loop", to: "exit", kind: "control" },
        { from: "exit", to: "loop", kind: "control" },
      ],
      [unit("u-loop", "bounded-loop"), unit("u-body"), exitUnit("u-exit")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).not.toContain("DEPENDENCY_CYCLE");
  });

  it("reports an ambiguous internal cycle inside a loop body", async () => {
    const b = bundle(
      [
        node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }),
        node("b1", "u-b1"),
        node("b2", "u-b2"),
        node("exit", "u-exit"),
      ],
      [
        { from: "loop", to: "b1", kind: "data" },
        { from: "loop", to: "b2", kind: "data" },
        { from: "loop", to: "exit", kind: "control" },
        { from: "exit", to: "loop", kind: "control" },
        { from: "b1", to: "b2", fromPort: "out", toPort: "x", kind: "data" },
        { from: "b2", to: "b1", fromPort: "out", toPort: "x", kind: "data" },
        { from: "b2", to: "exit", fromPort: "out", toPort: "x", kind: "data" },
      ],
      [unit("u-loop", "bounded-loop"), unit("u-b1"), unit("u-b2"), exitUnit("u-exit")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
    expect(issues.some((i) => i.message.includes("internal dependency cycle"))).toBe(true);
    expect(issues.some((i) => i.message.includes("ambiguous"))).toBe(true);
  });
});

describe("only the unique declared loop feedback edge is exempt", () => {
  const loopBundle = (
    extraEdges: PersistedGraphEdge[],
    nodes: PersistedGraphNode[] = [
      node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }),
      node("body", "u-body"),
      node("exit", "u-exit"),
    ],
  ): { graph: PersistedGraph; units: PersistedReasoningUnit[] } =>
    bundle(
      nodes,
      [
        { from: "loop", to: "body", kind: "data" },
        { from: "loop", to: "exit", kind: "control" },
        { from: "exit", to: "loop", kind: "control" },
        ...extraEdges,
      ],
      [unit("u-loop", "bounded-loop"), unit("u-body"), exitUnit("u-exit")],
    );

  it("rejects a body->loop data return", async () => {
    const issues = await validateArtifacts(
      loopBundle([{ from: "body", to: "loop", fromPort: "out", toPort: "x", kind: "data" }]),
    );
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("rejects an exit->loop return carried by an unnamed evidence edge", async () => {
    const issues = await validateArtifacts(
      loopBundle([{ from: "exit", to: "loop", kind: "evidence" }]),
    );
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("rejects a return from an unrelated direct successor of the loop", async () => {
    const b = bundle(
      [
        node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }),
        node("body", "u-body"),
        node("exit", "u-exit"),
        node("watcher", "u-watcher"),
      ],
      [
        { from: "loop", to: "body", kind: "data" },
        { from: "loop", to: "exit", kind: "control" },
        { from: "exit", to: "loop", kind: "control" },
        { from: "loop", to: "watcher", kind: "control" },
        { from: "watcher", to: "loop", kind: "control" },
      ],
      [unit("u-loop", "bounded-loop"), unit("u-body"), exitUnit("u-exit"), unit("u-watcher")],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("rejects a duplicated feedback edge", async () => {
    const issues = await validateArtifacts(
      loopBundle([{ from: "exit", to: "loop", kind: "control" }]),
    );
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });

  it("a control self edge on the loop node is a cycle, not its exit or feedback", async () => {
    // The loop unit itself outputs "continue", so a naive exit rule would
    // elect the loop as its own exit and excuse its self edge as feedback.
    const b = bundle(
      [node("loop", "u-loop", { isBoundedLoop: true, maxIterations: 5 }), node("body", "u-body")],
      [
        { from: "loop", to: "body", kind: "data" },
        { from: "loop", to: "loop", kind: "control" },
      ],
      [
        unit("u-loop", "bounded-loop", [{ name: "continue", type: "boolean", required: false }]),
        unit("u-body"),
      ],
    );
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("DEPENDENCY_CYCLE");
  });
});
