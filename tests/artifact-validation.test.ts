import { describe, expect, it } from "vitest";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validateArtifacts, loadGraphDirectory } from "../src/artifacts/semantic-validator.js";
import { artifactContentHash } from "../src/artifacts/hashes.js";
import { persistedEvalCaseToMetrics } from "../src/domain/persist-adapter.js";
import { subtractMoney, money } from "../src/domain/money.js";
import { evaluateMetric } from "../src/eval/index.js";
import type { PersistedGraph, PersistedReasoningUnit } from "../src/domain/persisted.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = join(ROOT, "graphs", "library");

function lib(name: string) {
  return loadGraphDirectory(join(LIBRARY, name));
}

function codes(issues: readonly { code: string; message: string }[]): string[] {
  return issues.map((i) => i.code);
}

/** Deterministic in-memory restamp: recomputes contentHash from canonical
 * content WITHOUT writing to disk. Kept for the idempotency test below;
 * the strict tests load the tracked bundles as-is, and the on-disk restamp
 * stays explicit via `npm run artifacts:restamp-hashes` with `npm run
 * artifacts:check` (`node scripts/restamp-artifact-hashes.mjs --check`)
 * verifying it non-mutatingly. */
function restamped(bundle: { graph: PersistedGraph; units: readonly PersistedReasoningUnit[] }): {
  graph: PersistedGraph;
  units: readonly PersistedReasoningUnit[];
} {
  return {
    graph: { ...bundle.graph, contentHash: artifactContentHash(bundle.graph) },
    units: bundle.units.map((u) => ({ ...u, contentHash: artifactContentHash(u) })),
  };
}

describe("graph library semantic validation", () => {
  it("accounting-reconciliation passes with no issues", async () => {
    const issues = await validateArtifacts(lib("accounting-reconciliation"));
    expect(issues).toEqual([]);
  });

  it("memory-leak-diagnosis passes with no issues", async () => {
    const issues = await validateArtifacts(lib("memory-leak-diagnosis"));
    expect(issues).toEqual([]);
  });

  it("both tracked bundles pass strict content-hash validation as loaded from disk", async () => {
    for (const name of ["accounting-reconciliation", "memory-leak-diagnosis"]) {
      const strict = await validateArtifacts(lib(name), { strictContentHashes: true });
      expect(strict).toEqual([]);
    }
  });

  it("restamping is idempotent: a restamped bundle restamps to the same hashes", () => {
    for (const name of ["accounting-reconciliation", "memory-leak-diagnosis"]) {
      const once = restamped(lib(name));
      const twice = restamped(once);
      expect(twice.graph.contentHash).toBe(once.graph.contentHash);
      for (let i = 0; i < once.units.length; i += 1) {
        expect(twice.units[i]!.contentHash).toBe(once.units[i]!.contentHash);
      }
    }
  });

  it("compiles both libraries through the current compiler (where representable)", async () => {
    for (const name of ["accounting-reconciliation", "memory-leak-diagnosis"]) {
      const issues = await validateArtifacts(lib(name));
      expect(codes(issues)).not.toContain("COMPILE");
    }
  });
});

describe("semantic validator rejections", () => {
  // Some rejection fixtures mutate LEAK units (leak-generate-hypotheses,
  // leak-run-one, collect-metrics), so the clone must come from the library
  // that actually contains the unit being mutated.
  const bases = {
    "accounting-reconciliation": lib("accounting-reconciliation"),
    "memory-leak-diagnosis": lib("memory-leak-diagnosis"),
  } as const;
  const clone = (
    name: keyof typeof bases,
  ): { graph: PersistedGraph; units: PersistedReasoningUnit[] } => ({
    graph: structuredClone(bases[name].graph),
    units: structuredClone(bases[name].units) as PersistedReasoningUnit[],
  });

  it("rejects an edge to an unknown port", async () => {
    const b = clone("accounting-reconciliation");
    (b.graph.edges as unknown as { toPort: string }[])[2]!.toPort = "nope";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("PORT");
  });

  it("rejects a port type mismatch", async () => {
    const b = clone("accounting-reconciliation");
    // compute-difference -> report: money -> (retype report input to boolean)
    const report = b.units.find((u) => u.id === "acct-recon-report")!;
    (report.inputs as unknown as { type: string }[])[0]!.type = "boolean";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("PORT");
  });

  it("rejects an unpinned or wrong unitVersion", async () => {
    const b = clone("accounting-reconciliation");
    const node = { ...b.graph.units[0]!, unitVersion: "9.9.9" };
    b.graph = { ...b.graph, units: [node, ...b.graph.units.slice(1)] };
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("UNIT_RESOLUTION");
  });

  it("rejects an uncovered required input", async () => {
    const b = clone("accounting-reconciliation");
    const diff = b.units.find((u) => u.id === "acct-recon-compute-difference")!;
    (diff.inputs as unknown as { name: string }[])[0]!.name = "expectedTotal";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("COVERAGE");
  });

  it("rejects a required capability the graph does not grant", async () => {
    const b = clone("accounting-reconciliation");
    const diff = b.units.find((u) => u.id === "acct-recon-compute-difference")!;
    (diff.requiredCapabilities as unknown as string[])[0] = "ledger.append";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("CAPABILITY");
  });

  it("rejects a loop node without a maxIterations cap", async () => {
    const b = clone("accounting-reconciliation");
    const loop = { ...b.graph.units.find((n) => n.nodeId === "match-timing")! };
    delete (loop as { maxIterations?: number }).maxIterations;
    b.graph = {
      ...b.graph,
      units: b.graph.units.map((n) => (n.nodeId === "match-timing" ? loop : n)),
    };
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("LOOP");
  });

  it("rejects a malformed contentHash", async () => {
    const b = clone("accounting-reconciliation");
    b.graph = { ...b.graph, contentHash: "not-a-hash" };
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("HASH");
  });

  it("verifies content hashes against canonical content in strict mode", async () => {
    const b = clone("accounting-reconciliation");
    b.graph = { ...b.graph, contentHash: artifactContentHash(b.graph) };
    for (const unit of b.units) {
      (unit as { contentHash?: string }).contentHash = "sha256:" + "0".repeat(64);
    }
    const strict = await validateArtifacts(b, { strictContentHashes: true });
    expect(codes(strict)).toContain("HASH");
  });

  it("collects SCHEMA issues without throwing on malformed structures", async () => {
    const b = clone("accounting-reconciliation");
    const malformedGraph = {
      ...b.graph,
      units: "not-an-array",
      edges: [{ from: {}, to: 42 }],
      evidence: [{ nope: true }],
    } as unknown as PersistedGraph;
    const malformedUnit = { id: "u-bad", version: "1.0.0" } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({ graph: malformedGraph, units: [malformedUnit] });
    expect(codes(issues)).toContain("SCHEMA");
    // graph.units is not an array, so no node can be resolved or
    // unresolved here: UNIT_RESOLUTION cannot arise from this fixture and
    // is asserted (against a real unresolved unit) nowhere else.
    expect(codes(issues)).toContain("PORT");
  });

  it("an unnamed evidence edge does not cover every evidence port", async () => {
    const b = clone("memory-leak-diagnosis");
    const gen = b.units.find((u) => u.id === "leak-generate-hypotheses")!;
    (gen.inputs as unknown as { name: string; type: string; required?: boolean }[]).push({
      name: "extraContext",
      type: "evidence",
      required: true,
    });
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("COVERAGE");
    expect(issues.some((i) => i.message.includes("extraContext"))).toBe(true);
  });

  it("an unnamed loop body feed covers the body's sole object input, not all inputs", async () => {
    const b = clone("memory-leak-diagnosis");
    // With two object-typed inputs the unnamed feed is ambiguous, so BOTH
    // inputs lose their feed coverage and each needs a named element feed.
    const runOne = b.units.find((u) => u.id === "leak-run-one")!;
    (runOne.inputs as unknown as { name: string; type: string; required?: boolean }[]).push({
      name: "context",
      type: "object",
      required: true,
    });
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("COVERAGE");
    expect(issues.some((i) => i.message.includes("context"))).toBe(true);
    expect(issues.some((i) => i.message.includes('"test"'))).toBe(true);
  });

  it("a static binding on an evidence port is refused", async () => {
    const b = clone("memory-leak-diagnosis");
    const collect = b.graph.units.find((n) => n.nodeId === "collect-metrics")!;
    (collect.staticBindings as unknown as { port: string; value: unknown }[]) = [
      { port: "metricsExport", value: "should-not-be-static" },
    ];
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("COVERAGE");
  });
});

describe("executable deterministic fixture (money subset)", () => {
  // The compute-difference unit is a deterministic money unit, so its eval
  // case executes end to end. The model-call units of both graphs are NOT
  // executable in this scaffold: there is no model wired in, by design.
  it("executes compute-difference and passes its declared check", () => {
    const bundle = lib("accounting-reconciliation");
    const fixture = bundle.evalCases!.find(
      (c) => c.id === "acct-recon-compute-difference-fixture",
    )!;
    const input = fixture.input.ports as { expected: string; recorded: string };
    const difference = subtractMoney(money(input.expected), money(input.recorded));
    const metrics = persistedEvalCaseToMetrics(fixture);
    const result = evaluateMetric(metrics[0]!, { difference: difference.amount });
    expect(result.passed).toBe(true);
  });
});

describe("authorization and metadata coherence (AUTH)", () => {
  const cloneLib = () =>
    structuredClone(lib("accounting-reconciliation")) as {
      graph: PersistedGraph;
      units: PersistedReasoningUnit[];
    };

  it("rejects a client-local unit in a graph not bound to a single client", async () => {
    const b = cloneLib();
    (b.units[0] as { scope?: string }).scope = "client-local";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("AUTH");
  });

  it("rejects a model-call unit when the graph authorizes no network", async () => {
    const b = cloneLib();
    (b.graph.authorizationBoundaries as { network: string }).network = "none";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("AUTH");
  });

  it("rejects client-scoped evidence in a graph not bound to a single client", async () => {
    const b = cloneLib();
    (
      ((b.graph as unknown as { evidence?: { scope?: string }[] }).evidence ?? [])[0] as {
        scope?: string;
      }
    ).scope = "client";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("AUTH");
  });

  it("rejects irreversible or non-idempotent side effects without required approval", async () => {
    const b = cloneLib();
    const u = b.units.find((x) => x.kind === "model-call")!;
    (u.sideEffects as { classification: string; approvalRequired: boolean }).classification =
      "irreversible";
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("AUTH");
  });

  it("rejects a deterministic unit that declares allowedTools", async () => {
    const b = cloneLib();
    const det = b.units.find((x) => x.kind === "deterministic")!;
    (det as unknown as { allowedTools?: string[] }).allowedTools = ["shell.exec"];
    const issues = await validateArtifacts(b);
    expect(codes(issues)).toContain("AUTH");
  });
});

describe("capability grant table is prototype-safe", () => {
  it("does not throw on __proto__ / constructor requiredCapabilities and does not treat them as granted", async () => {
    const bases = {
      "accounting-reconciliation": lib("accounting-reconciliation"),
      "memory-leak-diagnosis": lib("memory-leak-diagnosis"),
    } as const;
    for (const name of Object.keys(bases) as Array<keyof typeof bases>) {
      const b = {
        graph: structuredClone(bases[name].graph),
        units: structuredClone(bases[name].units) as PersistedReasoningUnit[],
      };
      const unit = b.units[0]!;
      (unit as unknown as { requiredCapabilities?: string[] }).requiredCapabilities = ["__proto__"];
      const issues = await validateArtifacts(b);
      expect(codes(issues)).toContain("CAPABILITY");
      expect(issues.some((i) => i.message.includes("__proto__"))).toBe(true);

      (unit as unknown as { requiredCapabilities?: string[] }).requiredCapabilities = [
        "constructor",
      ];
      const issues2 = await validateArtifacts(b);
      expect(codes(issues2)).toContain("CAPABILITY");
      expect(issues2.some((i) => i.message.includes("constructor"))).toBe(true);
    }
  });
});
