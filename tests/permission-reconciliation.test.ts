import { describe, expect, it } from "vitest";
import { validateArtifacts, loadGraphDirectory } from "../src/artifacts/semantic-validator.js";
import type { GraphBundle } from "../src/artifacts/semantic-validator.js";
import { Scheduler, type RuntimeGraph } from "../src/runtime/scheduler.js";
import { CapabilityRegistry, type Capability } from "../src/runtime/capabilities.js";
import { FailClosedPolicy, type PolicyRule } from "../src/policy/index.js";
import { createValidator } from "../schemas/index.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { PersistedGraph, PersistedReasoningUnit } from "../src/domain/persisted.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const v = createValidator();

function lib(name: string): GraphBundle {
  return loadGraphDirectory(join(ROOT, "graphs", "library", name));
}

function codes(issues: readonly { code: string; message: string }[]): string[] {
  return issues.map((i) => i.code);
}

const modelUnit: PersistedReasoningUnit = {
  id: "m",
  version: "1.0.0",
  name: "m",
  kind: "model-call",
  inputs: [{ name: "x", type: "string" }],
  outputs: [{ name: "out", type: "string" }],
  limits: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
  schemaVersion: "1.0.0",
  provenance: { origin: "authored", recordedAt: "2026-12-06T00:00:00Z" },
  owner: { name: "t" },
  scope: "portable",
  dependencies: [],
  assumptions: ["test fixture"],
  evidenceFreshness: { maxAgeSeconds: 0, onStale: "block" },
  uncertaintyPolicy: { mode: "bounded-confidence", minConfidence: 0.5 },
  allowedTools: ["local-model:inference"],
  sideEffects: { classification: "none", approvalRequired: false },
  testReferences: [{ id: "t", kind: "fixture" }],
  lifecycle: {
    state: "draft",
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  performance: [],
  contentHash: "sha256:" + "2".repeat(64),
} as PersistedReasoningUnit;

function graphWithPermissions(permissions: readonly string[]): PersistedGraph {
  return {
    id: "gp",
    version: "1.0.0",
    name: "gp",
    units: [{ nodeId: "n", unitId: "m", unitVersion: "1.0.0" }],
    edges: [],
    limits: { maxTotalSteps: 1, maxTotalTokens: 1, maxWallClockMs: 1, maxEvidenceRefs: 1 },
    goal: "test",
    globalInvariants: ["test"],
    requiredDeliverables: [{ name: "x" }],
    acceptanceTests: [{ id: "t", kind: "fixture" }],
    authorizationBoundaries: {
      client: { scope: "client-agnostic" },
      folder: { scope: "workspace", paths: ["graphs/library"] },
      network: "local-only",
    },
    permissions: permissions as PersistedGraph["permissions"],
    verification: { required: true },
    lifecycle: {
      state: "draft",
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
    },
    contentHash: "sha256:" + "3".repeat(64),
  } as PersistedGraph;
}

describe("finding 4: allowedTools reconcile with graph permissions", () => {
  it("both library bundles carry no PERMISSION issues (permissions cover their units' tools)", async () => {
    for (const name of ["accounting-reconciliation", "memory-leak-diagnosis"]) {
      const issues = await validateArtifacts(lib(name));
      expect(codes(issues)).not.toContain("PERMISSION");
      expect(issues).toEqual([]);
    }
  });

  it("a local-model:inference unit without the graph's network-local-model permission is rejected", async () => {
    const issues = await validateArtifacts({
      graph: graphWithPermissions(["local-read"]),
      units: [modelUnit],
    });
    const permissionIssues = issues.filter((i) => i.code === "PERMISSION");
    expect(permissionIssues).toHaveLength(1);
    expect(permissionIssues[0]!.message).toMatch(/network-local-model/);
  });

  it("the same bundle validates clean once the graph declares network-local-model", async () => {
    const issues = await validateArtifacts({
      graph: graphWithPermissions(["local-read", "network-local-model"]),
      units: [modelUnit],
    });
    expect(issues).toEqual([]);
  });

  it("an unsupported tool name fails closed even with generous permissions", async () => {
    const unit = {
      ...modelUnit,
      allowedTools: ["remote-model:inference"],
    } as PersistedReasoningUnit;
    const issues = await validateArtifacts({
      graph: graphWithPermissions(["local-read", "network-local-model"]),
      units: [unit],
    });
    const permissionIssues = issues.filter((i) => i.code === "PERMISSION");
    expect(permissionIssues).toHaveLength(2);
    expect(permissionIssues.map((i) => i.message).join(" ")).toMatch(/unsupported tool/);
    expect(permissionIssues.map((i) => i.message).join(" ")).toMatch(/no model-execution tool/);
  });

  it("a model-call unit that declares no model tool is a mismatch", async () => {
    const unit = { ...modelUnit, allowedTools: [] } as PersistedReasoningUnit;
    const issues = await validateArtifacts({
      graph: graphWithPermissions(["local-read", "network-local-model"]),
      units: [unit],
    });
    expect(
      issues.some((i) => i.code === "PERMISSION" && /no model-execution tool/.test(i.message)),
    ).toBe(true);
  });

  it("a non-string allowed tool is a PERMISSION issue", async () => {
    const unit = { ...modelUnit, allowedTools: [7] } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({
      graph: graphWithPermissions(["local-read", "network-local-model"]),
      units: [unit],
    });
    expect(
      issues.some((i) => i.code === "PERMISSION" && /non-string allowed tool/.test(i.message)),
    ).toBe(true);
  });
});

describe("finding 4: the graph permission set controls model execution at runtime", () => {
  const graph: RuntimeGraph = {
    id: "perm-runtime",
    nodes: [{ id: "infer", op: "local-model:inference", input: { prompt: "hi" } }],
  };
  const modelCapability: Capability = {
    name: "local-model:inference",
    version: "1.0.0",
    run: () => ({ ok: true }),
  };
  const registry = new CapabilityRegistry();
  registry.register(modelCapability);
  registry.seal();

  it("fails closed when the graph permission set does not grant network-local-model", async () => {
    for (const graphPermissions of [undefined, [], ["local-read"]]) {
      const options: ConstructorParameters<typeof Scheduler>[0] = {
        capabilities: registry,
        budget: { maxSteps: 5 },
        ...(graphPermissions === undefined ? {} : { graphPermissions }),
      };
      const result = await new Scheduler(options).run(graph);
      expect(result.status).toBe("failed");
      expect(result.detail).toMatch(/network-local-model/);
    }
  });

  it("executes the model op when the permission is declared, per attempt", async () => {
    const rules: PolicyRule[] = [
      {
        id: "allow-model",
        capability: "local-model:inference",
        effect: "allow",
      },
    ];
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      graphPermissions: ["network-local-model"],
      policy: new FailClosedPolicy(rules, "test-allow-model"),
    }).run(graph);
    expect(result.status).toBe("completed");
    expect(result.outputs["infer"]).toEqual({ ok: true });
  });
});

describe("finding 8: evidence contentHash is exactly sha256:<64 lowercase hex>", () => {
  const validEvidence = {
    evidenceId: "ev-1",
    kind: "document",
    source: "ledger://2026/apr",
    contentHash: "sha256:" + "a".repeat(64),
    retrievedAt: "2026-12-06T00:00:00Z",
    trust: "verified",
    scope: "workspace",
    uncertainty: { level: "low" },
  };

  it("the standalone schema accepts the runtime contract and rejects md5, short and mixed-case", () => {
    expect(v.validate("evidence-reference", validEvidence)).toEqual({ ok: true, errors: [] });
    for (const bad of [
      "md5:" + "a".repeat(32),
      "sha256:" + "a".repeat(63),
      "sha256:" + "A".repeat(64),
      "sha256:" + "a".repeat(65),
      "MD5:" + "a".repeat(32),
      "sha512:" + "a".repeat(128),
    ]) {
      expect(v.validate("evidence-reference", { ...validEvidence, contentHash: bad }).ok).toBe(
        false,
      );
    }
  });

  it("the embedded (eval-case input.evidence) schema enforces the same contract", () => {
    const ok = {
      id: "case-e",
      name: "Case E",
      input: { ports: {}, evidence: [validEvidence] },
      expected: { checks: [{ port: "sum", op: "money-equals", value: "1.00" }] },
    };
    expect(v.validate("eval-case", ok)).toEqual({ ok: true, errors: [] });
    const bad = {
      ...ok,
      input: { ports: {}, evidence: [{ ...validEvidence, contentHash: "md5:" + "a".repeat(32) }] },
    };
    expect(v.validate("eval-case", bad).ok).toBe(false);
  });

  it("the semantic validator reports a non-contracting standalone evidence hash as HASH", async () => {
    const base = lib("accounting-reconciliation");
    const graph = {
      ...base.graph,
      evidence: base.graph.evidence!.map((e) => ({ ...e, contentHash: "md5:" + "b".repeat(32) })),
    };
    const issues = await validateArtifacts({ ...base, graph } as GraphBundle);
    const hashIssues = issues.filter(
      (i) => i.code === "HASH" && /contentHash is not exactly sha256/.test(i.message),
    );
    expect(hashIssues).toHaveLength(2);
  });

  it("the semantic validator reports a non-contracting embedded evidence hash as HASH", async () => {
    const base = lib("accounting-reconciliation");
    const evalCase = {
      id: "case-x",
      name: "Case X",
      input: {
        ports: {},
        evidence: [{ ...validEvidence, contentHash: "sha256:" + "a".repeat(63) }],
      },
      expected: { checks: [{ port: "sum", op: "money-equals", value: "1.00" }] },
    };
    const issues = await validateArtifacts({ ...base, evalCases: [evalCase] } as GraphBundle);
    expect(
      issues.some(
        (i) =>
          i.code === "HASH" &&
          /embedded evidence/.test(i.message) &&
          /not exactly sha256/.test(i.message),
      ),
    ).toBe(true);
  });
});
