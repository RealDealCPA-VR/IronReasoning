import { describe, expect, it } from "vitest";
import { types } from "node:util";
import { compileGraph, type CompiledGraph, type GraphNodeDef } from "../src/compiler/compile.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import { InMemoryCheckpointStore } from "../src/runtime/checkpoint.js";
import { CapabilityRegistry, defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import { artifactContentHash } from "../src/artifacts/hashes.js";
import {
  TOOL_PERMISSIONS,
  isModelLikeTool,
  requiredPermissionForTool,
} from "../src/domain/permissions.js";
import type { Capability } from "../src/runtime/capabilities.js";
import type { Checkpoint } from "../src/runtime/checkpoint.js";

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

/** Re-stamps a tampered artifact so shape failures can be isolated. */
function restamp(tampered: CompiledGraph): CompiledGraph {
  const mutable = structuredClone(tampered) as CompiledGraph;
  return { ...mutable, contentHash: artifactContentHash(mutable) } as CompiledGraph;
}

function spyRegistry(name: string, counter: { n: number }): CapabilityRegistry {
  const reg = new CapabilityRegistry();
  const cap: Capability = {
    name,
    version: "1.0.0",
    run: () => {
      counter.n += 1;
      return { ok: true };
    },
  };
  reg.register(cap);
  reg.seal();
  return reg;
}

describe("finding 1: the closed vocabulary maps every permission-gated built-in", () => {
  it("maps the model op and the deterministic/ledger/retrieval/registry built-ins", () => {
    expect(requiredPermissionForTool("local-model:inference")).toBe("network-local-model");
    expect(requiredPermissionForTool("money.add")).toBe("capability:money");
    expect(requiredPermissionForTool("money.subtract")).toBe("capability:money");
    expect(requiredPermissionForTool("money.invariant")).toBe("capability:money");
    expect(requiredPermissionForTool("ledger.append")).toBe("capability:ledger");
    expect(requiredPermissionForTool("lexical.search")).toBe("capability:retrieval");
    expect(requiredPermissionForTool("registry.read")).toBe("local-read");
    // The table stays frozen and null-prototype.
    expect(Object.isFrozen(TOOL_PERMISSIONS)).toBe(true);
    expect(Object.getPrototypeOf(TOOL_PERMISSIONS)).toBe(null);
  });

  it("model-execution aliases are unmapped but ARE caught by the model-like heuristic", () => {
    // The guard is the closed vocabulary, not a regex alone: these names do
    // not map in the closed vocabulary, but the model-like heuristic flags
    // them, so the compiled-path rule must fail closed regardless of grants.
    expect(requiredPermissionForTool("llm.chat")).toBeUndefined();
    expect(requiredPermissionForTool("inference.remote")).toBeUndefined();
    expect(isModelLikeTool("llm.chat")).toBe(true);
    expect(isModelLikeTool("inference.remote")).toBe(true);
  });

  it("compileGraph refuses an alias op that is not explicitly granted", async () => {
    await expect(
      compileGraph({
        nodes: [{ id: "m", op: "llm.chat", outputType: "text", inputTypes: [] }],
        edges: [],
        limits,
        grantedCapabilities: ["money.add"],
      }),
    ).rejects.toMatchObject({ code: "CAPABILITY_NOT_GRANTED" });
    await expect(
      compileGraph({
        nodes: [{ id: "m", op: "inference.remote", outputType: "text", inputTypes: [] }],
        edges: [],
        limits,
        grantedCapabilities: ["money.add"],
      }),
    ).rejects.toMatchObject({ code: "CAPABILITY_NOT_GRANTED" });
  });

  it("runCompiled refuses an alias op that the artifact does not explicitly grant", async () => {
    for (const op of ["llm.chat", "inference.remote"]) {
      const spy = { n: 0 };
      const capabilities = spyRegistry(op, spy);
      const base = await compileGraph({
        nodes: [{ id: "p", op: "money.add", outputType: "money", inputTypes: ["money", "money"] }],
        edges: [],
        limits,
        grantedCapabilities: ["money.add"],
        graphPermissions: ["capability:money"],
      });
      // Forge the artifact: the alias op with NO explicit grant on the node.
      const forged = restamp({
        ...base,
        nodes: [
          {
            ...base.nodes[0],
            op,
            requiredCapabilities: [],
          },
        ],
      } as CompiledGraph);
      const result = await new Scheduler({
        capabilities,
        budget: { maxSteps: 5 },
        policy: allowAllPolicy,
      }).runCompiled(forged);
      expect(result.status).toBe("failed");
      expect(result.detail).toMatch(
        /outside the closed tool-permission vocabulary; a requiredCapabilities stamp does not authorize an unmapped model-like op/,
      );
      expect(spy.n).toBe(0);
    }
  });

  it("compiled path refuses llm.chat even with requiredCapabilities stamping it", async () => {
    const spy = { n: 0 };
    const capabilities = spyRegistry("llm.chat", spy as never);
    const base = await compileGraph({
      nodes: [{ id: "p", op: "money.add", outputType: "money", inputTypes: ["money", "money"] }],
      edges: [],
      limits,
      grantedCapabilities: ["money.add"],
      graphPermissions: ["capability:money"],
    });
    const forged = restamp({
      ...base,
      nodes: [{ ...base.nodes[0], op: "llm.chat", requiredCapabilities: ["llm.chat"] }],
    } as CompiledGraph);
    const result = await new Scheduler({
      capabilities,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(forged);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/closed tool-permission vocabulary/);
    expect(spy.n).toBe(0);
  });

  it("an explicitly granted custom op remains contractually executable on the compiled path", async () => {
    const spy = { n: 0 };
    const capabilities = spyRegistry("report.render", spy as never);
    const base = await compileGraph({
      nodes: [{ id: "p", op: "money.add", outputType: "money", inputTypes: ["money", "money"] }],
      edges: [],
      limits,
      grantedCapabilities: ["money.add"],
      graphPermissions: ["capability:money"],
    });
    const granted = restamp({
      ...base,
      nodes: [{ ...base.nodes[0], op: "report.render", requiredCapabilities: ["report.render"] }],
    } as CompiledGraph);
    const result = await new Scheduler({
      capabilities,
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(granted);
    expect(result.status, result.detail).toBe("completed");
    expect(spy.n).toBe(1);
  });

  it("a mapped built-in on the compiled path requires its graph permission", async () => {
    const nodeDef: GraphNodeDef = {
      id: "a",
      op: "money.add",
      outputType: "money",
      inputTypes: ["money", "money"],
      inputPorts: ["a", "b"],
      staticInputs: ["1.00", "2.00"],
    };
    const ungranted = await compileGraph({
      nodes: [nodeDef],
      edges: [],
      limits,
      grantedCapabilities: ["money.add"],
      graphPermissions: [],
    });
    const denied = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(ungranted);
    expect(denied.status).toBe("failed");
    expect(denied.detail).toMatch(/capability:money/);

    const granted = await compileGraph({
      nodes: [nodeDef],
      edges: [],
      limits,
      grantedCapabilities: ["money.add"],
      graphPermissions: ["capability:money"],
    });
    const ok = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 5 },
      policy: allowAllPolicy,
    }).runCompiled(granted);
    expect(ok.status, ok.detail).toBe("completed");
    expect(ok.outputs["a"]).toEqual({ sum: "3" });
  });

  it("the raw path keeps deterministic and custom ops policy-governed", async () => {
    const spy = { n: 0 };
    const cap: Capability = {
      name: "report.render",
      version: "1.0.0",
      run: () => {
        spy.n += 1;
        return { ok: true };
      },
    };
    const reg = new CapabilityRegistry();
    reg.register(cap);
    reg.seal();
    // The legacy raw path governs non-model ops through the policy alone:
    // the default policy allows only deterministic money, so a custom op is
    // refused there too — by policy, not by name inference.
    const result = await new Scheduler({
      capabilities: reg,
      budget: { maxSteps: 5 },
    }).run({ id: "g", nodes: [{ id: "m", op: "report.render", input: {} }] });
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/denied by policy/);
    expect(spy.n).toBe(0);
  });
});

describe("finding 5: InMemoryCheckpointStore.save never executes hostile content", () => {
  function assertRejected(fn: () => unknown, message: RegExp): void {
    try {
      fn();
      expect.fail("expected save to throw");
    } catch (err) {
      expect((err as Error).message).toMatch(message);
    }
  }

  it("refuses a Proxy checkpoint without tripping a trap", () => {
    let traps = 0;
    const proxy = new Proxy(
      {},
      {
        get(t, k, r) {
          traps += 1;
          return Reflect.get(t, k, r);
        },
        getOwnPropertyDescriptor(t, k) {
          traps += 1;
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
        ownKeys() {
          traps += 1;
          return Reflect.ownKeys({});
        },
      },
    );
    const store = new InMemoryCheckpointStore();
    expect(() => store.save(proxy as unknown as Checkpoint)).toThrow(/must not be a Proxy/);
    expect(traps).toBe(0);
  });

  it("refuses an accessor runId without executing the getter", () => {
    let getterCalls = 0;
    const store = new InMemoryCheckpointStore();
    const cp = {
      get runId() {
        getterCalls += 1;
        return "r1";
      },
      nodeId: "n",
      seq: 1,
      createdAt: "2026-12-07T00:00:00.000Z",
      state: { a: 1 },
    } as unknown as Checkpoint;
    assertRejected(() => store.save(cp), /runId must be a non-empty string/);
    expect(getterCalls).toBe(0);
    expect(store.latest("r1")).toBeUndefined();
  });

  it("refuses a Proxy state and an accessor state property with zero execution", () => {
    let traps = 0;
    let getterCalls = 0;
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(t, k, r) {
        traps += 1;
        return Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor(t, k) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      ownKeys() {
        traps += 1;
        return Reflect.ownKeys({});
      },
    };
    const store = new InMemoryCheckpointStore();
    assertRejected(
      () =>
        store.save({
          runId: "r",
          nodeId: "n",
          seq: 1,
          createdAt: "x",
          state: new Proxy({ a: 1 }, handler) as unknown,
        }),
      /state must not be a Proxy/,
    );
    expect(traps).toBe(0);
    assertRejected(
      () =>
        store.save({
          runId: "r",
          nodeId: "n",
          seq: 1,
          createdAt: "x",
          state: {
            get a() {
              getterCalls += 1;
              return 1;
            },
          },
        }),
      /accessor property 'a'/,
    );
    expect(getterCalls).toBe(0);
  });

  it("refuses function-valued and symbol-keyed state without executing anything", () => {
    const store = new InMemoryCheckpointStore();
    let called = false;
    assertRejected(
      () =>
        store.save({
          runId: "r",
          nodeId: "n",
          seq: 1,
          createdAt: "x",
          state: {
            fn: () => {
              called = true;
            },
          },
        }),
      /must not be a function/,
    );
    expect(called).toBe(false);
    const symbolState: Record<string | symbol, unknown> = { a: 1 };
    symbolState[Symbol("s")] = 2;
    assertRejected(
      () => store.save({ runId: "r", nodeId: "n", seq: 1, createdAt: "x", state: symbolState }),
      /symbol-keyed/,
    );
  });

  it("stores under the validated runId: the map key equals the cloned runId", () => {
    const store = new InMemoryCheckpointStore();
    const cp: Checkpoint = {
      runId: "run-1",
      nodeId: "n",
      seq: 1,
      createdAt: "2026-12-07T00:00:00.000Z",
      state: { a: 1 },
    };
    store.save(cp);
    const stored = store.latest("run-1")!;
    expect(stored).toBeDefined();
    expect(stored.runId).toBe("run-1");
    // The key is the validated runId, so a lookup under any other key misses.
    expect(store.latest("other")).toBeUndefined();
    // The stored copy is isolated and deep-frozen: later caller mutation
    // changes nothing, including the runId the store filed it under.
    (cp as { runId: string }).runId = "tampered";
    (cp.state as { a: number }).a = 99;
    expect(store.latest("run-1")!.runId).toBe("run-1");
    expect(store.latest("run-1")!.state).toEqual({ a: 1 });
    expect(store.latest("tampered")).toBeUndefined();
    expect(Object.isFrozen(stored)).toBe(true);
    expect(types.isProxy(stored.state)).toBe(false);
  });

  it("reads state through its own descriptor: a top-level state getter executes zero times", () => {
    let getterCalls = 0;
    const store = new InMemoryCheckpointStore();
    const cp = {
      runId: "r",
      nodeId: "n",
      seq: 1,
      createdAt: "x",
      get state() {
        getterCalls += 1;
        return { a: 1 };
      },
    } as unknown as Checkpoint;
    assertRejected(() => store.save(cp), /state must be a data property/);
    expect(getterCalls).toBe(0);
    expect(store.latest("r")).toBeUndefined();
  });

  it("accepts nested ordinary arrays and stores their contents", () => {
    const store = new InMemoryCheckpointStore();
    store.save({
      runId: "r",
      nodeId: "n",
      seq: 1,
      createdAt: "x",
      state: { items: [1, "two", { three: [true, null] }], meta: [] },
    });
    const stored = store.latest("r")!;
    expect(stored.state).toEqual({ items: [1, "two", { three: [true, null] }], meta: [] });
    expect(Array.isArray((stored.state as { items: unknown[] }).items)).toBe(true);
  });

  it("refuses hostile array metadata: custom non-enumerable props and unbounded length", () => {
    const store = new InMemoryCheckpointStore();
    const hidden = [1, 2, 3];
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "hidden" });
    assertRejected(
      () => store.save({ runId: "r", nodeId: "n", seq: 1, createdAt: "x", state: hidden }),
      /non-enumerable property 'extra'/,
    );
    const sparse = [0] as number[];
    sparse.length = 2_000_000_000;
    assertRejected(
      () => store.save({ runId: "r", nodeId: "n", seq: 1, createdAt: "x", state: sparse }),
      /invalid or unbounded array length/,
    );
  });
});
