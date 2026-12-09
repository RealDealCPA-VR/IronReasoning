import { describe, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraphDirectory } from "../src/artifacts/semantic-validator.js";
import { compileGraph } from "../src/compiler/compile.js";
import { evaluateMetric } from "../src/eval/index.js";
import {
  PersistedShapeError,
  persistedEvalCheckToMetric,
  persistedGraphToCompileInput,
  persistedLedgerRecordToRuntime,
} from "../src/domain/persist-adapter.js";
import type {
  PersistedEvalCheck,
  PersistedGraph,
  PersistedLedgerRecord,
} from "../src/domain/persisted.js";
import type { CompileError } from "../src/compiler/compile.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = join(ROOT, "graphs", "library");

function lib(name: string) {
  return loadGraphDirectory(join(LIBRARY, name));
}

describe("persistedGraphToCompileInput loop lowering", () => {
  it("propagates graph.permissions into graphPermissions verbatim", () => {
    const bundle = lib("accounting-reconciliation");
    const result = persistedGraphToCompileInput(bundle.graph, bundle.units);
    expect(result.ok).toBe(true);
    // Exact propagation: the persisted graph's authorization set rides into
    // the compile input element for element (reviewer finding 2).
    expect(result.input!.graphPermissions).toEqual([...bundle.graph.permissions]);
    expect(result.input!.graphPermissions).toHaveLength(bundle.graph.permissions.length);
  });

  it("compiled artifacts retain the graph's permissions and hash them", async () => {
    const bundle = lib("accounting-reconciliation");
    const withPerms = persistedGraphToCompileInput(bundle.graph, bundle.units);
    expect(withPerms.ok).toBe(true);
    const stripped: PersistedGraph = { ...bundle.graph, permissions: [] };
    const without = persistedGraphToCompileInput(stripped, bundle.units);
    expect(without.ok).toBe(true);

    const compiled = await compileGraph(withPerms.input!);
    // The artifact carries the graph's authorization set...
    expect(compiled.permissions).toEqual([...withPerms.input!.graphPermissions!].sort());
    // ...and the set is part of the hashed artifact: removing it changes
    // the contentHash.
    const bare = await compileGraph(without.input!);
    expect(compiled.contentHash).not.toBe(bare.contentHash);
    // Runtime behavior: runCompiled authorizes from the artifact, so a
    // model-permission graph compiles with its grants intact and a graph
    // without them compiles with an empty set.
    expect(withPerms.input!.graphPermissions!.length).toBeGreaterThan(0);
    expect(bare.permissions).toEqual([]);
  });

  it("an unknown permission in the propagated set is rejected by the compiler", async () => {
    const bundle = lib("accounting-reconciliation");
    const forged = {
      ...bundle.graph,
      permissions: [...bundle.graph.permissions, "not-a-real-permission"],
    } as PersistedGraph;
    const result = persistedGraphToCompileInput(forged, bundle.units);
    expect(result.ok).toBe(true);
    await expect(compileGraph(result.input!)).rejects.toMatchObject({
      name: "CompileError",
      code: "UNKNOWN_PERMISSION",
    } satisfies Partial<CompileError>);
  });

  it("memory-leak: loop body is the real body and exit units, derived from body-feed rules, deduplicated", () => {
    const bundle = lib("memory-leak-diagnosis");
    const result = persistedGraphToCompileInput(bundle.graph, bundle.units);
    expect(result.ok).toBe(true);
    const loops = result.input!.boundedLoops!;
    expect(loops).toHaveLength(1);
    const ids = new Set(loops[0]!.bodyNodeIds);
    // The loop node itself, the body fed by the unnamed element feed, and
    // the exit condition — no phantom participants, no duplicates.
    expect(ids).toEqual(new Set(["run-sandbox", "run-one", "run-exit"]));
    expect(loops[0]!.bodyNodeIds).toHaveLength(new Set(loops[0]!.bodyNodeIds).size);
    expect(loops[0]!.conditionNodeId).toBe("run-exit");
    expect(loops[0]!.maxIterations).toBe(10);
  });

  it("accounting-reconciliation: named element feeds make match-one a body participant", () => {
    const bundle = lib("accounting-reconciliation");
    const result = persistedGraphToCompileInput(bundle.graph, bundle.units);
    expect(result.ok).toBe(true);
    const loops = result.input!.boundedLoops!;
    expect(loops).toHaveLength(1);
    expect(new Set(loops[0]!.bodyNodeIds)).toEqual(
      new Set(["match-timing", "match-one", "match-exit"]),
    );
    expect(loops[0]!.conditionNodeId).toBe("match-exit");
  });

  it("preserves every edge: dependency-only edges keep order, slotted data edges keep slots", () => {
    const leak = lib("memory-leak-diagnosis");
    const result = persistedGraphToCompileInput(leak.graph, leak.units);
    expect(result.ok).toBe(true);
    // Every graph edge survives: 15 total, 11 slotted + 4 dependency-only
    // (2 control + the unnamed run-sandbox->run-one element feed + the
    // unnamed collect-metrics->generate-hypotheses evidence edge).
    expect(result.input!.edges).toHaveLength(leak.graph.edges.length);
    const depOnly = result.input!.edges.filter((e) => e.inputIndex === undefined);
    expect(depOnly).toHaveLength(4);
    expect(depOnly).toEqual(
      expect.arrayContaining([
        { from: "run-sandbox", to: "run-exit" },
        { from: "run-exit", to: "run-sandbox" },
        { from: "run-sandbox", to: "run-one" },
        { from: "collect-metrics", to: "generate-hypotheses" },
      ]),
    );
    // Slotted data edges still resolve their input slot.
    expect(result.input!.edges).toContainEqual({
      from: "collect-metrics",
      to: "isolate-growth",
      inputIndex: 0,
    });

    const recon = lib("accounting-reconciliation");
    const reconResult = persistedGraphToCompileInput(recon.graph, recon.units);
    expect(reconResult.ok).toBe(true);
    expect(reconResult.input!.edges).toHaveLength(recon.graph.edges.length);
    const reconDepOnly = reconResult.input!.edges.filter((e) => e.inputIndex === undefined);
    // control edges (4) + the unnamed evidence edge into match-timing (1)
    expect(reconDepOnly).toHaveLength(5);
    expect(reconDepOnly.every((e) => !("inputIndex" in e) || e.inputIndex === undefined)).toBe(
      true,
    );
  });

  it("a persisted control-only edge is preserved AND orders its source before its target", async () => {
    const leak = lib("memory-leak-diagnosis");
    const lowered = persistedGraphToCompileInput(leak.graph, leak.units);
    expect(lowered.ok).toBe(true);
    // The control edge run-sandbox -> run-exit (dependency-only) survived
    // lowering; compiling the lowered input must order the source strictly
    // before the target.
    expect(lowered.input!.edges).toContainEqual({ from: "run-sandbox", to: "run-exit" });
    const compiled = await compileGraph(lowered.input!);
    const order = new Map(compiled.nodes.map((n) => [n.id, n.order]));
    expect(order.get("run-sandbox")!).toBeLessThan(order.get("run-exit")!);
    // The unnamed evidence edge collect-metrics -> generate-hypotheses
    // orders its source before its target too.
    expect(lowered.input!.edges).toContainEqual({
      from: "collect-metrics",
      to: "generate-hypotheses",
    });
    expect(order.get("collect-metrics")!).toBeLessThan(order.get("generate-hypotheses")!);
  });

  it("refuses to lower a node whose unit is missing", () => {
    const bundle = lib("memory-leak-diagnosis");
    const graph = {
      ...bundle.graph,
      units: [...bundle.graph.units, { nodeId: "ghost", unitId: "no-such-unit" }],
    };
    const result = persistedGraphToCompileInput(graph, bundle.units);
    expect(result.ok).toBe(false);
    expect(result.errors?.join(" ")).toMatch(/ghost/);
  });
});

describe("persistedLedgerRecordToRuntime", () => {
  it("carries non-runtime fields in the payload and drops the persisted contentHash", () => {
    const record: PersistedLedgerRecord = {
      seq: 3,
      runId: "run-9",
      nodeId: "compute-difference",
      graphId: "accounting-reconciliation",
      type: "step-end",
      status: "ok",
      recordedAt: "2026-12-06T00:00:00Z",
      attempt: 1,
      evidenceRefs: ["evidence-statement-2026-09"],
      contentHash: "sha256:" + "a".repeat(64),
    };
    const runtime = persistedLedgerRecordToRuntime(record);
    expect(runtime).toEqual({
      seq: 3,
      ts: "2026-12-06T00:00:00Z",
      runId: "run-9",
      type: "step-end",
      payload: {
        nodeId: "compute-difference",
        graphId: "accounting-reconciliation",
        status: "ok",
        attempt: 1,
        evidenceRefs: ["evidence-statement-2026-09"],
      },
    });
    expect(JSON.stringify(runtime)).not.toContain("contentHash");
  });
});

describe("persistedEvalCheckToMetric", () => {
  it("maps expressible ops and refuses the rest", () => {
    const check: PersistedEvalCheck = { port: "difference", op: "money-equals", value: "0.00" };
    expect(persistedEvalCheckToMetric(check)).toEqual({
      kind: "decimal-invariant",
      field: "difference",
      expected: "0.00",
    });
    expect(() => persistedEvalCheckToMetric({ port: "x", op: "in-range" })).toThrow(
      PersistedShapeError,
    );
    expect(() => persistedEvalCheckToMetric({ port: "x", op: "equals" })).toThrow(
      PersistedShapeError,
    );
  });
});

describe("money-equals mapping stays semantically correct", () => {
  // The mapping is "money-equals" -> "decimal-invariant"; it is correct
  // because decimal-invariant compares NORMALIZED numeric decimals, not
  // trimmed strings.
  it("maps money-equals to decimal-invariant and passes equivalent decimals", () => {
    const check: PersistedEvalCheck = {
      port: "difference",
      op: "money-equals",
      value: "200.00",
    };
    const metric = persistedEvalCheckToMetric(check);
    expect(metric.kind).toBe("decimal-invariant");
    // Equivalent representations of the same amount pass...
    expect(evaluateMetric(metric, { difference: "200.0" }).passed).toBe(true);
    expect(evaluateMetric(metric, { difference: "200" }).passed).toBe(true);
    expect(evaluateMetric(metric, { difference: "0200.000" }).passed).toBe(true);
    expect(evaluateMetric(metric, { difference: "+200.00" }).passed).toBe(true);
    // ...and a different amount, or a malformed value, fails closed.
    expect(evaluateMetric(metric, { difference: "201.00" }).passed).toBe(false);
    expect(evaluateMetric(metric, { difference: "not-a-number" }).passed).toBe(false);
    expect(evaluateMetric(metric, {}).passed).toBe(false);
  });
});

describe("persistedEvidenceToRuntime", () => {
  it("maps kind, trust and preserves scope and uncertainty", async () => {
    const { persistedEvidenceToRuntime } = await import("../src/domain/persist-adapter.js");
    const runtime = persistedEvidenceToRuntime({
      evidenceId: "ev-1",
      kind: "document",
      source: "ledger://2026/apr",
      contentHash: "sha256:" + "a".repeat(64),
      retrievedAt: "2026-12-06T00:00:00Z",
      trust: "verified",
      scope: "client",
      uncertainty: { level: "medium", reason: "single sample" },
    });
    expect(runtime.id).toBe("ev-1");
    expect(runtime.kind).toBe("document");
    expect(runtime.trust).toBe("trusted");
    expect(runtime.scope).toBe("client");
    expect(runtime.uncertainty).toEqual({ level: "medium", reason: "single sample" });
  });

  it("refuses persisted kinds with no runtime equivalent", async () => {
    const { persistedEvidenceToRuntime, PersistedShapeError } = await import(
      "../src/domain/persist-adapter.js"
    );
    expect(() =>
      persistedEvidenceToRuntime({
        evidenceId: "ev-2",
        kind: "manual-note",
        source: "s",
        contentHash: "sha256:" + "a".repeat(64),
        retrievedAt: "2026-12-06T00:00:00Z",
        trust: "verified",
        scope: "workspace",
        uncertainty: { level: "low" },
      }),
    ).toThrow(PersistedShapeError);
  });
});
