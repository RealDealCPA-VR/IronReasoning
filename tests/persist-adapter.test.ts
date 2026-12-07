import { describe, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraphDirectory } from "../src/artifacts/semantic-validator.js";
import { evaluateMetric } from "../src/eval/index.js";
import {
  PersistedShapeError,
  persistedEvalCheckToMetric,
  persistedGraphToCompileInput,
  persistedLedgerRecordToRuntime,
} from "../src/domain/persist-adapter.js";
import type { PersistedEvalCheck, PersistedLedgerRecord } from "../src/domain/persisted.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = join(ROOT, "graphs", "library");

function lib(name: string) {
  return loadGraphDirectory(join(LIBRARY, name));
}

describe("persistedGraphToCompileInput loop lowering", () => {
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

  it("drops only edges that carry no input slot, and reports how many", () => {
    const leak = lib("memory-leak-diagnosis");
    // control edges (2) + the unnamed run-sandbox->run-one element feed (1)
    // + the unnamed collect-metrics->generate-hypotheses evidence edge (1)
    expect(persistedGraphToCompileInput(leak.graph, leak.units).droppedEdges).toBe(4);
    const recon = lib("accounting-reconciliation");
    // control edges (4) + the unnamed evidence edge into match-timing (1)
    expect(persistedGraphToCompileInput(recon.graph, recon.units).droppedEdges).toBe(5);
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
