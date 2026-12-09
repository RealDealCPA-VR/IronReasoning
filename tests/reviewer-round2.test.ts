import { describe, expect, it } from "vitest";
import {
  compileGraph,
  type CompiledGraph,
  type CompileInput,
  type GraphNodeDef,
} from "../src/compiler/compile.js";
import { compiledGraphToRuntimeGraph } from "../src/runtime/compiled-graph.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import { CapabilityRegistry, type Capability } from "../src/runtime/capabilities.js";
import { artifactContentHash } from "../src/artifacts/hashes.js";
import { isModelLikeTool } from "../src/domain/permissions.js";
import { validateArtifacts } from "../src/artifacts/semantic-validator.js";
import type { GraphBundle } from "../src/artifacts/semantic-validator.js";
import { persistedGraphToCompileInput } from "../src/domain/persist-adapter.js";
import type { PersistedGraph, PersistedReasoningUnit } from "../src/domain/persisted.js";

const limits = {
  maxNodes: 16,
  maxEdges: 32,
  maxFanIn: 4,
  maxFanOut: 4,
  maxLoopIterations: 10,
};

const allowAllPolicy = {
  name: "test-policy",
  decide: () => ({ allowed: true, reason: "allow" }),
} as const;

function node(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
  return { id, op: "test.op", outputType: "unit", inputTypes: [], ...overrides };
}

function baseInput(partial: Partial<CompileInput> = {}): CompileInput {
  return {
    nodes: [node("a")],
    edges: [],
    limits,
    grantedCapabilities: ["test.op", "local-model:inference", "remote-model:chat"],
    ...partial,
  };
}

/** Re-stamps a tampered artifact so shape-level failures can be isolated. */
function restamp(tampered: CompiledGraph): CompiledGraph {
  const mutable = structuredClone(tampered) as CompiledGraph;
  return { ...mutable, contentHash: artifactContentHash(mutable) } as CompiledGraph;
}

/** A registry with a model capability the tests can spy on. */
function modelRegistry(name: string, run: Capability["run"]): CapabilityRegistry {
  const reg = new CapabilityRegistry();
  reg.register({ name, version: "1.0.0", run });
  reg.register({ name: "test.op", version: "1.0.0", run: () => "ok" });
  reg.register({ name: "test.sink", version: "1.0.0", run: () => "ok" });
  reg.seal();
  return reg;
}

describe("finding 1: unmapped model-like capability names fail closed", () => {
  const graph = {
    id: "model-like",
    nodes: [{ id: "m", op: "remote-model:chat", input: { prompt: "hi" } }],
  };

  it("isModelLikeTool flags model-like names but not deterministic ops", () => {
    expect(isModelLikeTool("remote-model:chat")).toBe(true);
    expect(isModelLikeTool("model.invoke")).toBe(true);
    expect(isModelLikeTool("MyModel.op")).toBe(true);
    expect(isModelLikeTool("money.add")).toBe(false);
    expect(isModelLikeTool("local-model:inference")).toBe(true); // mapped, granted separately
  });

  it("the raw run path refuses an unmapped model-like op even with generous grants", async () => {
    let invoked = 0;
    const registry = modelRegistry("remote-model:chat", () => {
      invoked += 1;
      return { ok: true };
    });
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      // Ambient authority granting the model permission must not rescue an
      // op name the closed vocabulary does not map.
      graphPermissions: ["network-local-model"],
      policy: allowAllPolicy,
    }).run(graph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/closed tool-permission vocabulary/);
    expect(invoked).toBe(0);
  });

  it("the compiled path refuses an unmapped model-like op before dispatch", async () => {
    let invoked = 0;
    const registry = modelRegistry("remote-model:chat", () => {
      invoked += 1;
      return { ok: true };
    });
    // The compiler stamps the op into the node's own requiredCapabilities,
    // so an explicitly granted alias IS authorized (explicit grant). The
    // bypass case is an artifact whose node carries NO explicit grant: it
    // fails closed on the closed tool-permission vocabulary, even with a
    // model-like name and generous ambient grants.
    const compiled = await compileGraph(
      baseInput({
        nodes: [node("m", { op: "remote-model:chat" })],
        graphPermissions: ["local-read"],
      }),
    );
    const ungranted = restamp({
      ...compiled,
      nodes: [{ ...compiled.nodes[0], requiredCapabilities: [] }],
    } as CompiledGraph);
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      graphPermissions: ["network-local-model"],
      policy: allowAllPolicy,
    }).runCompiled(ungranted);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/closed tool-permission vocabulary/);
    expect(invoked).toBe(0);
  });
});

describe("finding 2: permissions are part of the compiled artifact, not ambient", () => {
  it("stamps validated, deduplicated, sorted permissions into the artifact", async () => {
    const compiled = await compileGraph(
      baseInput({
        graphPermissions: ["network-local-model", "local-read", "network-local-model"],
      }),
    );
    expect(compiled.permissions).toEqual(["local-read", "network-local-model"]);
    // Changing the permission set changes the content hash.
    const without = await compileGraph(baseInput({ graphPermissions: [] }));
    expect(compiled.contentHash).not.toBe(without.contentHash);
  });

  it("rejects permission names outside the closed vocabulary", async () => {
    await expect(
      compileGraph(
        baseInput({ graphPermissions: ["network-local-model", "remote-model:free"] as never }),
      ),
    ).rejects.toMatchObject({ code: "UNKNOWN_PERMISSION" });
  });

  it("runCompiled authorizes from the artifact's own permissions, not the scheduler's", async () => {
    let invoked = 0;
    const registry = modelRegistry("local-model:inference", () => {
      invoked += 1;
      return { ok: true };
    });
    const nodeDef = node("m", { op: "local-model:inference" });
    // The artifact declares the grant; the scheduler declares none.
    const granted = await compileGraph(
      baseInput({ nodes: [nodeDef], graphPermissions: ["network-local-model"] }),
    );
    const ok = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(granted);
    expect(ok.status, ok.detail).toBe("completed");
    expect(invoked).toBe(1);

    // The artifact grants nothing; scheduler-wide graphPermissions are
    // ignored (ambient authority) and the model op is refused.
    const ungranted = await compileGraph(baseInput({ nodes: [nodeDef], graphPermissions: [] }));
    const denied = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      graphPermissions: ["network-local-model"],
      policy: allowAllPolicy,
    }).runCompiled(ungranted);
    expect(denied.status).toBe("failed");
    expect(denied.detail).toMatch(/network-local-model/);
    expect(invoked).toBe(1);
  });

  it("the lowering refuses permission names outside the closed vocabulary and honors legacy artifacts", async () => {
    const base = await compileGraph(
      baseInput({ nodes: [node("m", { op: "local-model:inference" })], graphPermissions: [] }),
    );
    expect(() =>
      compiledGraphToRuntimeGraph(
        restamp({ ...base, permissions: ["network:remote"] } as unknown as CompiledGraph),
      ),
    ).toThrow(/closed\s+permission vocabulary|closed permission vocabulary/);
    // A legacy artifact without a permissions field grants nothing.
    const clone = structuredClone(base) as unknown as Record<string, unknown>;
    delete clone["permissions"];
    const legacy = restamp(clone as unknown as CompiledGraph);
    expect(() => compiledGraphToRuntimeGraph(legacy)).not.toThrow();
  });
});

describe("finding 4: envelope selection rejects Proxy/accessor envelopes without running code", () => {
  it("refuses a Proxy output envelope and never trips a trap", async () => {
    let traps = 0;
    let sinkInvoked = 0;
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(t, k, r) {
        traps += 1;
        return Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor(t, k) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      getPrototypeOf() {
        traps += 1;
        return Object.prototype;
      },
      ownKeys() {
        traps += 1;
        return Reflect.ownKeys({});
      },
    };
    const registry = new CapabilityRegistry();
    registry.register({
      name: "test.proxy",
      version: "1.0.0",
      run: () => new Proxy({ sum: "3.5" }, handler),
    });
    registry.register({
      name: "test.sink",
      version: "1.0.0",
      run: () => {
        sinkInvoked += 1;
        return "ok";
      },
    });
    registry.seal();
    const compiled = await compileGraph(
      baseInput({
        nodes: [
          node("p", { op: "test.proxy", outputs: ["sum"] }),
          node("c", { op: "test.sink", inputTypes: ["unit"] }),
        ],
        edges: [{ from: "p", to: "c", inputIndex: 0, fromOutput: "sum" }],
        grantedCapabilities: ["test.proxy", "test.sink"],
      }),
    );
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(compiled);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/returned a Proxy output/);
    expect(traps).toBe(0);
    expect(sinkInvoked).toBe(0);
  });

  it("refuses an accessor output envelope without invoking the getter", async () => {
    let getterCalls = 0;
    let sinkInvoked = 0;
    const registry = new CapabilityRegistry();
    registry.register({
      name: "test.accessor",
      version: "1.0.0",
      run: () => {
        const hostile: Record<string, unknown> = {};
        Object.defineProperty(hostile, "sum", {
          enumerable: true,
          get() {
            getterCalls += 1;
            return "3.5";
          },
        });
        return hostile;
      },
    });
    registry.register({
      name: "test.sink",
      version: "1.0.0",
      run: () => {
        sinkInvoked += 1;
        return "ok";
      },
    });
    registry.seal();
    const compiled = await compileGraph(
      baseInput({
        nodes: [
          node("p", { op: "test.accessor", outputs: ["sum"] }),
          node("c", { op: "test.sink", inputTypes: ["unit"] }),
        ],
        edges: [{ from: "p", to: "c", inputIndex: 0, fromOutput: "sum" }],
        grantedCapabilities: ["test.accessor", "test.sink"],
      }),
    );
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(compiled);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/accessor property 'sum'/);
    expect(getterCalls).toBe(0);
    expect(sinkInvoked).toBe(0);
  });
});

describe("finding 3: capability outputs validation is descriptor-safe and inert-first", () => {
  function countingProxy<T extends object>(target: T): { proxy: T; traps: () => number } {
    let count = 0;
    const proxy = new Proxy(target, {
      get(t, k, r) {
        count += 1;
        return Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor(t, k) {
        count += 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      ownKeys(t) {
        count += 1;
        return Reflect.ownKeys(t);
      },
      has(t, k) {
        count += 1;
        return Reflect.has(t, k);
      },
    });
    return { proxy, traps: () => count };
  }

  it("rejects a Proxy outputs array before running any trap", () => {
    const reg = new CapabilityRegistry();
    const { proxy, traps } = countingProxy(["sum"]);
    expect(() =>
      reg.register({ name: "s", version: "1.0.0", outputs: proxy, run() {} } as never),
    ).toThrow(/outputs must not be a Proxy/);
    expect(traps()).toBe(0);
  });

  it("rejects accessor elements, holes, extra keys and symbols without reading values", () => {
    const reg = new CapabilityRegistry();
    let getterCalls = 0;
    const accessor = [""];
    Object.defineProperty(accessor, 0, {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "sum";
      },
    });
    expect(() =>
      reg.register({ name: "s", version: "1.0.0", outputs: accessor, run() {} } as never),
    ).toThrow(/accessors are rejected/);
    expect(getterCalls).toBe(0);

    const hole = new Array(2);
    hole[1] = "sum";
    expect(() =>
      reg.register({ name: "h", version: "1.0.0", outputs: hole, run() {} } as never),
    ).toThrow(/hole/);

    const extra = ["sum"];
    (extra as unknown as Record<string, unknown>)["peek"] = true;
    expect(() =>
      reg.register({ name: "e", version: "1.0.0", outputs: extra, run() {} } as never),
    ).toThrow(/unexpected own property "peek"/);

    const sym = ["sum"];
    (sym as unknown as Record<symbol, unknown>)[Symbol("x")] = true;
    expect(() =>
      reg.register({ name: "y", version: "1.0.0", outputs: sym, run() {} } as never),
    ).toThrow(/symbol-keyed/);
  });

  it("still rejects empty, non-string and duplicate outputs", () => {
    const reg = new CapabilityRegistry();
    expect(() =>
      reg.register({ name: "a", version: "1.0.0", outputs: [], run() {} } as never),
    ).toThrow(/outputs must be/);
    expect(() =>
      reg.register({ name: "b", version: "1.0.0", outputs: [42], run() {} } as never),
    ).toThrow(/outputs must be/);
    expect(() =>
      reg.register({ name: "c", version: "1.0.0", outputs: ["a", "a"], run() {} } as never),
    ).toThrow(/duplicates/);
  });

  it("copies the array off own data descriptors; caller mutations cannot reach the snapshot", () => {
    const reg = new CapabilityRegistry();
    const outputs = ["sum", "diff"];
    reg.register({ name: "x", version: "1.0.0", outputs, run() {} });
    const snap = reg.get("x").outputs as readonly string[];
    expect(snap).toEqual(["sum", "diff"]);
    expect(snap).not.toBe(outputs);
    expect(Object.isFrozen(snap)).toBe(true);
    (outputs as string[]).push("evil");
    outputs[0] = "evil";
    expect(reg.get("x").outputs).toEqual(["sum", "diff"]);
  });

  const f7Unit: PersistedReasoningUnit = {
    id: "u",
    version: "1.0.0",
    name: "u",
    kind: "deterministic",
    inputs: [{ name: "x", type: "string", required: true }],
    outputs: [{ name: "y", type: "string" }],
    limits: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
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

  const f7Graph: PersistedGraph = {
    id: "g",
    version: "1.0.0",
    name: "g",
    units: [{ nodeId: "n", unitId: "u", unitVersion: "1.0.0" }],
    edges: [],
    limits: { maxTotalSteps: 1, maxTotalTokens: 1, maxWallClockMs: 1, maxEvidenceRefs: 1 },
    goal: "test",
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
  } as PersistedGraph;

  const f7Bundle = (unit: PersistedReasoningUnit): GraphBundle =>
    ({ graph: f7Graph, units: [unit] }) as GraphBundle;

  describe("finding 7: duplicate port names fail closed", () => {
    it("validateArtifacts emits PORT issues for duplicate inputs and outputs, before edge/coverage passes", async () => {
      const dup = {
        ...f7Unit,
        inputs: [
          { name: "x", type: "string", required: true },
          { name: "x", type: "string", required: true },
        ],
        outputs: [
          { name: "y", type: "string" },
          { name: "y", type: "string" },
        ],
      } as PersistedReasoningUnit;
      const issues = await validateArtifacts(f7Bundle(dup));
      const ports = issues.filter((i) => i.code === "PORT");
      expect(ports).toHaveLength(2);
      expect(ports[0]!.message).toMatch(/duplicate input port "x"/);
      expect(ports[1]!.message).toMatch(/duplicate output port "y"/);
    });

    it("conflicting duplicate types are called out in the message", async () => {
      const dup = {
        ...f7Unit,
        inputs: [
          { name: "x", type: "string", required: true },
          { name: "x", type: "number", required: true },
        ],
      } as PersistedReasoningUnit;
      const issues = await validateArtifacts(f7Bundle(dup));
      const port = issues.find((i) => i.code === "PORT");
      expect(port).toBeDefined();
      expect(port!.message).toMatch(/conflicting types "string" and "number"/);
    });

    it("persistedGraphToCompileInput fails closed for direct adapter callers", () => {
      const dupInput = {
        ...f7Unit,
        inputs: [
          { name: "x", type: "string", required: true },
          { name: "x", type: "number", required: true },
        ],
      } as PersistedReasoningUnit;
      const r1 = persistedGraphToCompileInput(f7Graph, [dupInput]);
      expect(r1.ok).toBe(false);
      expect(r1.errors![0]).toMatch(
        /duplicate input port "x" with conflicting types "string" and "number"/,
      );
      expect(r1.input).toBeUndefined();

      const dupOutput = {
        ...f7Unit,
        outputs: [
          { name: "y", type: "string" },
          { name: "y", type: "boolean" },
        ],
      } as PersistedReasoningUnit;
      const r2 = persistedGraphToCompileInput(f7Graph, [dupOutput]);
      expect(r2.ok).toBe(false);
      expect(r2.errors![0]).toMatch(/duplicate output port "y"/);
    });

    it("a clean bundle still lowers and validates without PORT issues", async () => {
      const issues = await validateArtifacts(f7Bundle(f7Unit));
      expect(issues.filter((i) => i.code === "PORT")).toHaveLength(0);
      const lowered = persistedGraphToCompileInput(f7Graph, [f7Unit]);
      expect(lowered.ok).toBe(true);
      expect(lowered.input!.nodes[0]!.inputTypes).toEqual(["any"]);
    });
  });
});
