import { describe, expect, it } from "vitest";
import { createValidator, SCHEMA_NAMES } from "../schemas/index.js";

const v = createValidator();

const validUnit = {
  id: "unit-alpha",
  version: "1.0.0",
  name: "Alpha",
  kind: "deterministic",
  inputs: [{ name: "a", type: "money", required: true }],
  outputs: [{ name: "sum", type: "money" }],
  limits: { maxSteps: 1, maxTokens: 100, timeoutMs: 1000 },
};

const validGraph = {
  id: "graph-alpha",
  version: "1.0.0",
  name: "Alpha graph",
  units: [{ nodeId: "n1", unitId: "unit-alpha", unitVersion: "1.0.0" }],
  edges: [{ from: "n1", to: "n1", kind: "control" }],
  limits: {
    maxTotalSteps: 10,
    maxTotalTokens: 1000,
    maxWallClockMs: 60000,
    maxEvidenceRefs: 10,
  },
};

const validEvidence = {
  evidenceId: "ev-1",
  kind: "document",
  source: "ledger://2026/apr",
  contentHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
};

const validLedgerRecord = {
  seq: 1,
  runId: "run-1",
  nodeId: "n1",
  type: "step-end",
  status: "ok",
  recordedAt: "2026-12-06T00:00:00Z",
};

const validEvalCase = {
  id: "case-alpha",
  name: "Alpha case",
  input: { ports: { a: "1.00" } },
  expected: { checks: [{ port: "sum", op: "money-equals", value: "1.00" }] },
};

describe("AJV schema validation", () => {
  it("exposes the five published schema names", () => {
    expect([...SCHEMA_NAMES]).toEqual([
      "reasoning-unit",
      "graph",
      "evidence-reference",
      "ledger-record",
      "eval-case",
    ]);
  });

  it("accepts a valid reasoning unit", () => {
    expect(v.validate("reasoning-unit", validUnit)).toEqual({ ok: true, errors: [] });
  });

  it("rejects a reasoning unit with a bad id and a missing limit", () => {
    const bad = {
      ...validUnit,
      id: "Bad_Id_Uppercase",
      limits: { maxSteps: 1, maxTokens: 100 },
    };
    const result = v.validate("reasoning-unit", bad);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/id/);
    expect(result.errors.join(" ")).toMatch(/timeoutMs/);
  });

  it("rejects a reasoning unit with an unknown kind", () => {
    const result = v.validate("reasoning-unit", { ...validUnit, kind: "quantum" });
    expect(result.ok).toBe(false);
  });

  it("accepts a valid graph and rejects one with an unknown extra property", () => {
    expect(v.validate("graph", validGraph)).toEqual({ ok: true, errors: [] });
    const result = v.validate("graph", { ...validGraph, surprise: true });
    expect(result.ok).toBe(false);
  });

  it("rejects a graph whose limits fall below one", () => {
    const result = v.validate("graph", {
      ...validGraph,
      limits: { ...validGraph.limits, maxTotalSteps: 0 },
    });
    expect(result.ok).toBe(false);
  });

  it("accepts a valid evidence reference and rejects a bad contentHash", () => {
    expect(v.validate("evidence-reference", validEvidence)).toEqual({ ok: true, errors: [] });
    const result = v.validate("evidence-reference", {
      ...validEvidence,
      contentHash: "not-a-hash",
    });
    expect(result.ok).toBe(false);
  });

  it("accepts a valid ledger record and rejects an unknown type", () => {
    expect(v.validate("ledger-record", validLedgerRecord)).toEqual({ ok: true, errors: [] });
    const result = v.validate("ledger-record", { ...validLedgerRecord, type: "yolo" });
    expect(result.ok).toBe(false);
  });

  it("accepts a valid eval case and rejects an empty checks array", () => {
    expect(v.validate("eval-case", validEvalCase)).toEqual({ ok: true, errors: [] });
    const result = v.validate("eval-case", {
      ...validEvalCase,
      expected: { checks: [] },
    });
    expect(result.ok).toBe(false);
  });

  it("returns a helpful error for an unknown schema id", () => {
    expect(v.validate("nope" as never, {})).toEqual({
      ok: false,
      errors: ["unknown schema: nope"],
    });
  });
});
