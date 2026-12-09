import { describe, expect, it } from "vitest";
import { createValidator, SCHEMA_NAMES } from "../schemas/index.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require_ = createRequire(import.meta.url);
const addFormats = require_("ajv-formats") as (ajv: Ajv2020) => Ajv2020;

const v = createValidator();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The PRD 5.2 metadata block shared by the valid fixtures below. */
const unitMetadata = {
  schemaVersion: "1.0.0",
  provenance: { origin: "authored", recordedAt: "2026-12-06T00:00:00Z" },
  owner: { name: "RealDealCPA-VR" },
  scope: "portable",
  dependencies: [{ id: "money.subtract", version: "1.0.0", kind: "capability" }],
  assumptions: ["Deterministic capability call: the same inputs always produce the same output."],
  evidenceFreshness: { maxAgeSeconds: 0, onStale: "block" },
  uncertaintyPolicy: { mode: "deterministic-exact", minConfidence: 1 },
  allowedTools: [],
  sideEffects: { classification: "none", approvalRequired: false },
  testReferences: [{ id: "unit-alpha-fixture", kind: "fixture", path: "graphs/library" }],
  lifecycle: {
    state: "draft",
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  performance: [],
};

const validUnit = {
  id: "unit-alpha",
  version: "1.0.0",
  name: "Alpha",
  kind: "deterministic",
  inputs: [{ name: "a", type: "money", required: true }],
  outputs: [{ name: "sum", type: "money" }],
  limits: { maxSteps: 1, maxTokens: 100, timeoutMs: 1000 },
  ...unitMetadata,
  contentHash: "sha256:" + "0".repeat(64),
};

const validGraph = {
  id: "graph-alpha",
  version: "1.0.0",
  name: "Alpha graph",
  goal: "Prove the alpha graph contract.",
  units: [{ nodeId: "n1", unitId: "unit-alpha", unitVersion: "1.0.0" }],
  edges: [{ from: "n1", to: "n1", kind: "control" }],
  limits: {
    maxTotalSteps: 10,
    maxTotalTokens: 1000,
    maxWallClockMs: 60000,
    maxEvidenceRefs: 10,
  },
  globalInvariants: ["the same inputs always produce the same output"],
  requiredDeliverables: [{ name: "sum" }],
  acceptanceTests: [{ id: "unit-alpha-fixture", kind: "fixture", path: "graphs/library" }],
  authorizationBoundaries: {
    client: { scope: "client-agnostic" },
    folder: { scope: "workspace", paths: ["graphs/library"] },
    network: "local-only",
  },
  permissions: ["local-read"],
  verification: { required: true, modes: ["deterministic"] },
  lifecycle: {
    state: "draft",
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  contentHash: "sha256:" + "1".repeat(64),
};

const validEvidence = {
  evidenceId: "ev-1",
  kind: "document",
  source: "ledger://2026/apr",
  contentHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  retrievedAt: "2026-12-06T00:00:00Z",
  trust: "verified",
  scope: "workspace",
  uncertainty: { level: "low" },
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

  it("accepts an input-free reasoning unit (compile-only loop exit conditions)", () => {
    const unit = { ...validUnit, inputs: [] };
    expect(v.validate("reasoning-unit", unit)).toEqual({ ok: true, errors: [] });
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

  it("requires clientId for single-client and paths for workspace/repository scopes", () => {
    const noClientId = v.validate("graph", {
      ...validGraph,
      authorizationBoundaries: {
        ...validGraph.authorizationBoundaries,
        client: { scope: "single-client" },
      },
    });
    expect(noClientId.ok).toBe(false);
    expect(noClientId.errors.join(" ")).toMatch(/clientId/);
    const withClientId = v.validate("graph", {
      ...validGraph,
      authorizationBoundaries: {
        ...validGraph.authorizationBoundaries,
        client: { scope: "single-client", clientId: "client-1" },
      },
    });
    expect(withClientId.ok).toBe(true);
    const clientAgnosticWithId = v.validate("graph", {
      ...validGraph,
      authorizationBoundaries: {
        ...validGraph.authorizationBoundaries,
        client: { scope: "client-agnostic", clientId: "client-1" },
      },
    });
    expect(clientAgnosticWithId.ok).toBe(false);
    const noPaths = v.validate("graph", {
      ...validGraph,
      authorizationBoundaries: {
        ...validGraph.authorizationBoundaries,
        folder: { scope: "workspace" },
      },
    });
    expect(noPaths.ok).toBe(false);
    expect(noPaths.errors.join(" ")).toMatch(/paths/);
  });

  it("accepts a valid evidence reference and rejects a bad contentHash", () => {
    expect(v.validate("evidence-reference", validEvidence)).toEqual({ ok: true, errors: [] });
    const result = v.validate("evidence-reference", {
      ...validEvidence,
      contentHash: "not-a-hash",
    });
    expect(result.ok).toBe(false);
  });

  it("rejects an evidence reference missing timestamp, trust, scope or uncertainty", () => {
    for (const key of ["retrievedAt", "trust", "scope", "uncertainty"] as const) {
      const { [key]: _dropped, ...rest } = validEvidence;
      void _dropped;
      const result = v.validate("evidence-reference", rest);
      expect(result.ok).toBe(false);
      expect(result.errors.join(" ")).toMatch(new RegExp(key));
    }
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

describe("schema.json discriminated union", () => {
  // The bundle schema is not one of the five named schemas; it resolves its
  // $refs against the sibling schema files. Compile it together with all of
  // them so the refs must actually resolve here, not just pass
  // meta-schema validation.
  const ajv = addFormats(new Ajv2020({ allErrors: true, strict: false }));
  for (const f of [
    "reasoning-unit.schema.json",
    "graph.schema.json",
    "evidence-reference.schema.json",
    "ledger-record.schema.json",
    "eval-case.schema.json",
    "schema.json",
  ]) {
    ajv.addSchema(JSON.parse(readFileSync(join(ROOT, "schemas", f), "utf8")));
  }
  const validateBundle = (data: unknown): { ok: boolean; errors: string[] } => {
    const fn = ajv.getSchema("https://iron-reasoning.local/schemas/schema.json")!;
    const ok = fn(data) as boolean;
    return {
      ok,
      errors: ok
        ? []
        : (fn.errors ?? []).map(
            (e: { instancePath: string; message?: string }) =>
              `${e.instancePath} ${e.message ?? ""}`,
          ),
    };
  };

  const wrapped: Record<string, unknown> = {
    "reasoning-unit": { kind: "reasoning-unit", reasoningUnit: validUnit },
    graph: { kind: "graph", graph: validGraph },
    "evidence-reference": { kind: "evidence-reference", evidenceReference: validEvidence },
    "ledger-record": { kind: "ledger-record", ledgerRecord: validLedgerRecord },
    "eval-case": { kind: "eval-case", evalCase: validEvalCase },
  };

  it("accepts all five payloads wrapped under their kind", () => {
    for (const [kind, bundle] of Object.entries(wrapped)) {
      expect(kind).toBe((bundle as { kind: string }).kind);
      const result = validateBundle(bundle);
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it("rejects a missing payload for the declared kind", () => {
    expect(validateBundle({ kind: "graph" }).ok).toBe(false);
  });

  it("rejects a payload that does not match its kind", () => {
    const result = validateBundle({ kind: "graph", reasoningUnit: validUnit });
    expect(result.ok).toBe(false);
  });

  it("rejects mixed payloads even when one matches the kind", () => {
    const result = validateBundle({
      kind: "eval-case",
      evalCase: validEvalCase,
      ledgerRecord: validLedgerRecord,
    });
    expect(result.ok).toBe(false);
  });

  it("rejects a payload without any kind", () => {
    expect(validateBundle({ graph: validGraph }).ok).toBe(false);
  });

  it("rejects an invalid payload referenced through the union", () => {
    const badUnit = { ...validUnit, id: "Bad_Id" };
    const result = validateBundle({ kind: "reasoning-unit", reasoningUnit: badUnit });
    expect(result.ok).toBe(false);
  });
});
