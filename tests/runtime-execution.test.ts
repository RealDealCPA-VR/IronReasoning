import { describe, expect, it } from "vitest";
import * as runtimePublic from "../src/runtime/index.js";
import { compileGraph, type GraphNodeDef } from "../src/compiler/compile.js";
import { CompiledGraphError, compiledGraphToRuntimeGraph } from "../src/runtime/compiled-graph.js";
import { defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import type { Capability, CapabilityRegistry } from "../src/runtime/capabilities.js";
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
      nodes: [{ id: "ghost", op: "ghost.capability" }],
    };
    // Explicit policy: the default scheduler policy denies model.invoke, so
    // these rules authorize the intended capability failure (missing
    // capability, not denial) and the ordinary-IJ fallback separately.
    const policy = new FailClosedPolicy([
      { id: "allow-model-invoke", capability: "ghost.capability", effect: "allow" },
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

describe("compiled graph execution (runCompiled)", () => {
  it("compiled-graph and Scheduler APIs are reachable from the runtime public subpath", () => {
    expect(typeof runtimePublic.compiledGraphToRuntimeGraph).toBe("function");
    expect(runtimePublic.CompiledGraphError).toBeInstanceOf(Function);
    expect(typeof runtimePublic.Scheduler.prototype.runCompiled).toBe("function");
  });

  type SlotInvoke = { name: string; input: unknown };
  function slotRegistry(invoke: (call: SlotInvoke) => unknown): CapabilityRegistry {
    const voidCap: Capability = {
      name: "slot.void",
      version: "1.0.0",
      run() {
        return undefined;
      },
    };
    const produce: Capability = {
      name: "slot.produce",
      version: "1.0.0",
      run() {
        return 7;
      },
    };
    const consume: Capability = {
      name: "slot.consume",
      version: "1.0.0",
      run(input) {
        return invoke({ name: "slot.consume", input });
      },
    };
    const dep: Capability = {
      name: "slot.dep",
      version: "1.0.0",
      run(input) {
        return invoke({ name: "slot.dep", input });
      },
    };
    const base = defaultCapabilityRegistry();
    const registry = {
      get(name: string) {
        if (name === produce.name) return produce;
        if (name === consume.name) return consume;
        if (name === dep.name) return dep;
        if (name === voidCap.name) return voidCap;
        return base.get(name);
      },
      has: (n: string) =>
        [produce.name, consume.name, dep.name, voidCap.name].includes(n) || base.has(n),
    } as unknown as CapabilityRegistry;
    return registry;
  }

  function slotNode(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
    return {
      id,
      op: "slot.produce",
      outputType: "number",
      inputTypes: [],
      ...overrides,
    };
  }

  const compileLimits = {
    maxNodes: 16,
    maxEdges: 32,
    maxFanIn: 4,
    maxFanOut: 4,
    maxLoopIterations: 10,
  };

  it("delivers producer output plus a static input to the downstream capability", async () => {
    const calls: SlotInvoke[] = [];
    const compiled = await compileGraph({
      nodes: [
        slotNode("produce"),
        slotNode("consume", {
          op: "slot.consume",
          inputTypes: ["number", "string"],
          staticInputs: [null, "static-audit-year"],
        }),
      ],
      edges: [{ from: "produce", to: "consume", inputIndex: 0 }],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce", "slot.consume"],
    });
    const scheduler = new Scheduler({
      capabilities: slotRegistry((call) => {
        calls.push(call);
        return { received: call.input };
      }),
      budget: { maxSteps: 10 },
      policy: {
        name: "test-policy",
        decide: (capability: string) =>
          capability.startsWith("slot.")
            ? { allowed: true, reason: "test allow" }
            : { allowed: false, reason: "denied" },
      },
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    expect(result.outputs["produce"]).toBe(7);
    expect(calls).toEqual([{ name: "slot.consume", input: [7, "static-audit-year"] }]);
    expect(result.outputs["consume"]).toEqual({ received: [7, "static-audit-year"] });
  });

  it("dependency-only edges order execution without injecting any input", async () => {
    const calls: SlotInvoke[] = [];
    const compiled = await compileGraph({
      nodes: [
        slotNode("first", { op: "slot.dep" }),
        slotNode("second", {
          op: "slot.consume",
          inputTypes: ["string"],
          staticInputs: ["only-static"],
        }),
      ],
      edges: [{ from: "first", to: "second" }],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce", "slot.dep", "slot.consume"],
    });
    const scheduler = new Scheduler({
      capabilities: slotRegistry((call) => {
        calls.push(call);
        return { saw: call.input };
      }),
      budget: { maxSteps: 10 },
      policy: {
        name: "test-policy",
        decide: () => ({ allowed: true, reason: "test allow" }),
      },
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    // Execution order is observed through the invoked capability names:
    // the dependency-only edge made "second" (slot.consume) run strictly
    // after "first" (slot.dep), while its input is exactly its static
    // input — a dependency-only edge injects nothing.
    expect(calls.map((c) => c.name)).toEqual(["slot.dep", "slot.consume"]);
    expect(calls[0]!.input).toEqual([]);
    expect(calls[1]!.input).toEqual(["only-static"]);
    expect(result.outputs["second"]).toEqual({ saw: ["only-static"] });
  });

  it("fails closed on absent producer output, duplicate slots, loops and malformed artifacts", async () => {
    const scheduler = new Scheduler({
      capabilities: slotRegistry(() => ({})),
      budget: { maxSteps: 10 },
      policy: { name: "test-policy", decide: () => ({ allowed: true, reason: "allow" }) },
    });
    const compiled = await compileGraph({
      nodes: [
        slotNode("produce", { op: "slot.dep" }),
        slotNode("consume", { op: "slot.consume", inputTypes: ["number"] }),
      ],
      edges: [{ from: "produce", to: "consume", inputIndex: 0 }],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce", "slot.dep", "slot.consume"],
    });
    // A producer that ran but produced no defined output is absent: the
    // consumer fails closed instead of receiving an undefined slot.
    const voided = await compileGraph({
      nodes: [
        slotNode("produce", { op: "slot.void" }),
        slotNode("consume", { op: "slot.consume", inputTypes: ["number"] }),
      ],
      edges: [{ from: "produce", to: "consume", inputIndex: 0 }],
      limits: compileLimits,
      grantedCapabilities: ["slot.void", "slot.consume"],
    });
    const voidResult = await scheduler.runCompiled(voided);
    expect(voidResult.status).toBe("failed");
    expect(voidResult.detail).toMatch(/absent producer output/);
    expect(voidResult.detail).toMatch(/produce/);

    const malformed = {
      ...compiled,
      edges: [{ from: "ghost", to: "consume", inputIndex: 0 }],
    } as typeof compiled;
    const failedArtifact = await scheduler.runCompiled(malformed);
    expect(failedArtifact.status).toBe("failed");
    expect(failedArtifact.detail).toMatch(/invalid compiled artifact: .*ghost/);

    const looped = await compileGraph({
      nodes: [slotNode("iter"), slotNode("cond", { inputTypes: ["number"] })],
      edges: [{ from: "iter", to: "cond", inputIndex: 0 }],
      boundedLoops: [{ bodyNodeIds: ["iter", "cond"], maxIterations: 3, conditionNodeId: "cond" }],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce"],
    });
    const loopResult = await scheduler.runCompiled(looped);
    expect(loopResult.status).toBe("failed");
    expect(loopResult.detail).toMatch(/loop runtime is not implemented/);

    const dup = {
      ...compiled,
      edges: [
        { from: "produce", to: "consume", inputIndex: 0 },
        { from: "produce", to: "consume", inputIndex: 0 },
      ],
    } as typeof compiled;
    const dupResult = await scheduler.runCompiled(dup);
    expect(dupResult.status).toBe("failed");
    expect(dupResult.detail).toMatch(/already fed by another producer/);

    // The exported converter throws the same failures directly.
    expect(() => compiledGraphToRuntimeGraph(dup)).toThrow(CompiledGraphError);
    expect(() =>
      compiledGraphToRuntimeGraph({
        ...compiled,
        contentHash: "not-a-hash",
      } as typeof compiled),
    ).toThrow(/contentHash/);
  });

  it("feeds built-in named-input capabilities through compiled input ports", async () => {
    const registry = defaultCapabilityRegistry();
    const producer: Capability = {
      name: "test.produce-money",
      version: "1.0.0",
      run() {
        return "3.50";
      },
    };
    const compiled = await compileGraph({
      nodes: [
        {
          id: "a",
          op: "money.add",
          outputType: "money",
          inputTypes: ["money", "money"],
          inputPorts: ["a", "b"],
          staticInputs: ["1.00", "2.50"],
        },
        {
          id: "s",
          op: "money.subtract",
          outputType: "money",
          inputTypes: ["money", "money"],
          inputPorts: ["a", "b"],
          staticInputs: [null, "0.25"],
        },
        {
          id: "p",
          op: "test.produce-money",
          outputType: "money",
          inputTypes: [],
          staticInputs: [],
        },
      ],
      edges: [{ from: "p", to: "s", inputIndex: 0 }],
      limits: compileLimits,
      grantedCapabilities: ["money.add", "money.subtract", "test.produce-money"],
      graphPermissions: ["capability:money"],
    });
    const scheduler = new Scheduler({
      // The producer's output feeds money.subtract's "a" port, so the
      // capability receives {a: "3.50", b: "0.25"}: named ports, slot by
      // slot, with a producer output and a static input combined.
      capabilities: {
        get: (n: string) => (n === producer.name ? producer : registry.get(n)),
        has: (n: string) => registry.has(n),
      } as CapabilityRegistry,
      budget: { maxSteps: 10 },
      policy: { name: "p", decide: () => ({ allowed: true, reason: "allow" }) },
    });
    const result = await scheduler.runCompiled(compiled);
    expect(result.status).toBe("completed");
    expect(result.outputs["a"]).toEqual({ sum: "3.5" });
    expect(result.outputs["s"]).toEqual({ difference: "3.25" });
  });

  it("fails closed when the compiled contentHash does not match the content", async () => {
    const compiled = await compileGraph({
      nodes: [slotNode("produce"), slotNode("consume", { inputTypes: ["number"] })],
      edges: [{ from: "produce", to: "consume", inputIndex: 0 }],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce", "slot.consume"],
    });
    const scheduler = new Scheduler({
      capabilities: slotRegistry(() => ({})),
      budget: { maxSteps: 10 },
      policy: { name: "p", decide: () => ({ allowed: true, reason: "allow" }) },
    });
    const tampered = {
      ...compiled,
      nodes: compiled.nodes.map((n) => (n.id === "consume" ? { ...n, op: "slot.other" } : n)),
    } as typeof compiled;
    const result = await scheduler.runCompiled(tampered);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/contentHash does not match/);
    expect(() => compiledGraphToRuntimeGraph(tampered)).toThrow(CompiledGraphError);
  });

  it("fails closed on malformed limits, order indexes or bounded-loop metadata", async () => {
    const compiled = await compileGraph({
      nodes: [slotNode("produce")],
      edges: [],
      limits: compileLimits,
      grantedCapabilities: ["slot.produce"],
    });
    const badLimits = {
      ...compiled,
      limits: { ...compiled.limits, maxNodes: Number.NaN },
    } as typeof compiled;
    expect(() => compiledGraphToRuntimeGraph(badLimits)).toThrow(/limits\.maxNodes/);
    const badOrder = {
      ...compiled,
      nodes: [{ ...compiled.nodes[0]!, order: 7 }],
    } as typeof compiled;
    expect(() => compiledGraphToRuntimeGraph(badOrder)).toThrow(/order/);
    const badLoops = {
      ...compiled,
      boundedLoops: [{ bodyNodeIds: ["ghost"], maxIterations: 2, conditionNodeId: "ghost" }],
    } as typeof compiled;
    expect(() => compiledGraphToRuntimeGraph(badLoops)).toThrow(/unknown body node 'ghost'/);
  });
});
