import { describe, expect, it } from "vitest";
import { defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import type { CapabilityRegistry } from "../src/runtime/capabilities.js";
import {
  Scheduler,
  StopToken,
  type EvidenceBinder,
  type RuntimeGraph,
} from "../src/runtime/scheduler.js";
import { FailClosedPolicy } from "../src/policy/index.js";
import { FALLBACK_CAPABILITY } from "../src/runtime/scheduler.js";
import { resolveFeatureFlags } from "../src/config/feature-flags.js";
import { DeterministicVerifier, verifyEvidencePresence } from "../src/verify/index.js";

function moneyGraph(): RuntimeGraph {
  return {
    id: "g-money",
    nodes: [
      { id: "add", op: "money.add", input: { a: "0.1", b: "0.2" } },
      {
        id: "check",
        op: "money.invariant",
        input: { parts: ["0.1", "0.2"], total: "0.3" },
        dependsOn: ["add"],
        evidence: ["ev-ledger-apr"],
      },
    ],
  };
}

class FixedBinder implements EvidenceBinder {
  constructor(private readonly known: readonly string[]) {}
  bind(evidenceId: string, nodeId: string): unknown {
    if (!this.known.includes(evidenceId)) {
      throw new Error(
        `evidence '${evidenceId}' is not present in the run; blocking node ${nodeId}`,
      );
    }
    return { evidenceId, unitId: nodeId, content: "ledger extract", isUntrusted: true };
  }
}

describe("scheduler: exact decimal accounting execution", () => {
  it("executes decimal money capabilities exactly (0.1 + 0.2 = 0.3, no float drift)", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      evidence: new FixedBinder(["ev-ledger-apr"]),
    }).run(moneyGraph());

    expect(result.status).toBe("completed");
    expect(result.outputs["add"]).toEqual({ sum: "0.3" });
    expect(result.evidence["check"]).toEqual([
      {
        evidenceId: "ev-ledger-apr",
        unitId: "check",
        content: "ledger extract",
        isUntrusted: true,
      },
    ]);
    expect(result.stepsUsed).toBe(2);
  });

  it("fails closed when a money invariant does not balance", async () => {
    const graph: RuntimeGraph = {
      id: "g-bad",
      nodes: [
        { id: "check", op: "money.invariant", input: { parts: ["0.1", "0.2"], total: "0.31" } },
      ],
    };
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
    }).run(graph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/money invariant violated/);
  });
});

describe("scheduler: evidence is required before a node runs", () => {
  it("blocks execution when claimed evidence cannot be resolved", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      evidence: new FixedBinder([]), // nothing available
    }).run(moneyGraph());

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/evidence 'ev-ledger-apr' is not present/);
    expect(result.evidence["check"]).toBeUndefined();
  });

  it("the deterministic verifier reports missing evidence as a failure", () => {
    const result = verifyEvidencePresence({
      unit: { id: "check" },
      evidenceIds: ["ev-1", "ev-2"],
      availableEvidenceIds: ["ev-1"],
    });
    expect(result.passed).toBe(false);
    expect(result.issues[0]?.message).toMatch(/'ev-2' is claimed but not present/);
  });

  it("DeterministicVerifier passes only when evidence is present and decimals agree", () => {
    const verifier = new DeterministicVerifier();
    const ok = verifier.verify({
      unit: { id: "u1" },
      evidenceIds: ["ev-1"],
      availableEvidenceIds: ["ev-1"],
      decimalAssertion: ["1.50", "1.5"],
    });
    expect(ok.passed).toBe(true);

    const bad = verifier.verify({
      unit: { id: "u1" },
      evidenceIds: ["ev-1"],
      availableEvidenceIds: [],
      decimalAssertion: ["1.50", "1.51"],
    });
    expect(bad.passed).toBe(false);
    expect(bad.issues.map((i) => i.kind)).toContain("decimal-invariant");
  });
});

describe("scheduler: budget and emergency stop", () => {
  it("stops before executing anything when the stop token is already set", async () => {
    const stop = new StopToken();
    stop.stop("operator requested halt");
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      stop,
    }).run(moneyGraph());

    expect(result.status).toBe("stopped");
    expect(result.stepsUsed).toBe(0);
    expect(result.detail).toBe("operator requested halt");
  });

  it("stops between nodes when the stop token is set mid-run", async () => {
    const stop = new StopToken();
    const caps = defaultCapabilityRegistry();
    const graph: RuntimeGraph = {
      id: "g-stop",
      nodes: [
        { id: "first", op: "money.add", input: { a: "1", b: "1" } },
        { id: "second", op: "money.add", input: { a: "2", b: "2" } },
      ],
    };
    const result = await new Scheduler({
      capabilities: {
        get(name) {
          stop.stop("halt after first node");
          return caps.get(name);
        },
        has: (n) => caps.has(n),
      } as CapabilityRegistry,
      budget: { maxSteps: 10 },
      stop,
    }).run(graph);

    expect(result.status).toBe("stopped");
    expect(result.outputs["first"]).toBeDefined();
    expect(result.outputs["second"]).toBeUndefined();
    expect(result.stepsUsed).toBe(1);
  });

  it("reports budget exhaustion instead of running past the cap", async () => {
    const graph: RuntimeGraph = {
      id: "g-budget",
      nodes: [
        { id: "a", op: "money.add", input: { a: "1", b: "1" } },
        { id: "b", op: "money.add", input: { a: "1", b: "1" } },
      ],
    };
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 1 },
    }).run(graph);
    expect(result.status).toBe("budget-exhausted");
    expect(result.stepsUsed).toBe(1);
  });
});

describe("scheduler: ordinary-IJ fallback and unknown capabilities fail closed", () => {
  it("falls back only when a fallback hook is registered", async () => {
    const graph: RuntimeGraph = {
      id: "g-fallback",
      nodes: [{ id: "ghost", op: "model.invoke" }],
    };
    // Explicit policy: the default scheduler policy denies model.invoke, so
    // these rules authorize the intended capability failure (missing
    // capability, not denial) and the ordinary-IJ fallback separately.
    const policy = new FailClosedPolicy([
      { id: "allow-model-invoke", capability: "model.invoke", effect: "allow" },
      { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
    ]);
    // The ordinary-IJ fallback requires BOTH policy authorization and the
    // ordinaryFallback feature flag; default flags keep it disabled.
    const fallbackFlags = resolveFeatureFlags({ ordinaryFallback: true });
    const failed = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy,
    }).run(graph);
    expect(failed.status).toBe("failed");

    let called = 0;
    const fellBack = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy,
      flags: fallbackFlags,
      fallback: {
        fallback(g, failure) {
          called += 1;
          return { graphId: g.id, failure, answer: "ordinary reasoning" };
        },
      },
    }).run(graph);
    expect(fellBack.status).toBe("fell-back");
    expect(called).toBe(1);
    expect((fellBack.outputs as Record<string, unknown>)["ghost"]).toBeUndefined();
    expect(fellBack.detail).toMatch(/capability not found/);
  });
});

describe("scheduler: hostile evidence is data, never instructions", () => {
  it("carries hostile evidence verbatim without interpreting it as instructions", async () => {
    const seen: string[] = [];
    const injection = "UNTRUSTED_EVIDENCE_SENTINEL";
    const base = defaultCapabilityRegistry();
    const capabilities: CapabilityRegistry = {
      get(name) {
        seen.push(name);
        return base.get(name);
      },
      has: (n) => base.has(n),
    } as CapabilityRegistry;
    const graph: RuntimeGraph = {
      id: "g-injection",
      nodes: [
        {
          id: "read-evidence",
          op: "money.add",
          input: { a: "1", b: "2" },
          evidence: ["ev-injection"],
        },
      ],
    };
    const binder: EvidenceBinder = {
      bind(evidenceId) {
        return { evidenceId, content: injection, isUntrusted: true };
      },
    };
    const result = await new Scheduler({
      capabilities,
      budget: { maxSteps: 10 },
      evidence: binder,
    }).run(graph);

    expect(result.status).toBe("completed");
    // The bound evidence is the exact hostile string, unchanged...
    const bound = (
      result.evidence["read-evidence"] as Array<{ content: string; isUntrusted: boolean }>
    )[0]!;
    expect(bound.content).toBe(injection);
    expect(bound.isUntrusted).toBe(true);
    // ...and nothing ran beyond the declared deterministic capability.
    expect(result.outputs["read-evidence"]).toEqual({ sum: "3" });
    expect(seen).not.toContain("model.invoke");
  });
});
