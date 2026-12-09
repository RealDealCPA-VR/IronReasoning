import { describe, expect, it } from "vitest";
import { CapabilityRegistry, defaultCapabilityRegistry } from "../src/runtime/capabilities.js";
import type { CapabilityRegistry as CapabilityRegistryType } from "../src/runtime/capabilities.js";
import { FALLBACK_CAPABILITY, Scheduler, type RuntimeGraph } from "../src/runtime/scheduler.js";
import { InMemoryCheckpointStore } from "../src/runtime/checkpoint.js";
import type { Checkpoint, CheckpointStore } from "../src/runtime/checkpoint.js";
import { GLOBAL_LIMIT_BOUNDS } from "../src/domain/limits.js";
import { FailClosedPolicy, denyAllPolicy } from "../src/policy/index.js";
import type { PolicyRule } from "../src/policy/index.js";
import type { FeatureFlags } from "../src/config/feature-flags.js";
import { resolveFeatureFlags } from "../src/config/feature-flags.js";

function countingRegistry(): { registry: CapabilityRegistryType; calls: () => number } {
  const base = defaultCapabilityRegistry();
  const invoked: string[] = [];
  const registry: CapabilityRegistryType = {
    get(name) {
      invoked.push(name);
      return base.get(name);
    },
    has: (n) => base.has(n),
  } as CapabilityRegistryType;
  return { registry, calls: () => invoked.length };
}

describe("scheduler: checkpoints", () => {
  /** A minimal store: ONLY async save/latest/list (no record method). */
  class AsyncOnlyStore implements CheckpointStore {
    readonly stored: Checkpoint[] = [];
    async save(checkpoint: Checkpoint): Promise<void> {
      this.stored.push(checkpoint);
    }
    async latest(runId: string): Promise<Checkpoint | undefined> {
      return [...this.stored].reverse().find((c) => c.runId === runId);
    }
    async list(runId: string): Promise<Checkpoint[]> {
      return this.stored.filter((c) => c.runId === runId);
    }
  }

  const twoNodeGraph: RuntimeGraph = {
    id: "g-ckpt",
    nodes: [
      { id: "a", op: "money.add", input: { a: "1", b: "2" } },
      { id: "b", op: "money.add", input: { a: "10", b: "20" } },
    ],
  };

  it("works with a store implementing only save/latest/list with async save", async () => {
    const store = new AsyncOnlyStore();
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      checkpoints: store,
    }).run(twoNodeGraph);
    expect(result.status).toBe("completed");
    expect(await store.list("run-g-ckpt")).toHaveLength(2);
  });

  it("records checkpoints with monotonic seq 1..N and the expected per-node state", async () => {
    const store = new AsyncOnlyStore();
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      checkpoints: store,
    }).run(twoNodeGraph);
    expect(result.status).toBe("completed");
    const cps = await store.list("run-g-ckpt");
    expect(cps.map((c) => c.seq)).toEqual([1, 2]);
    expect(cps.map((c) => c.nodeId)).toEqual(["a", "b"]);
    expect(cps[0]!.state).toEqual({ outputs: { a: { sum: "3" } } });
    expect(cps[1]!.state).toEqual({ outputs: { b: { sum: "30" } } });
    expect(cps.every((c) => typeof c.createdAt === "string")).toBe(true);
  });

  it("a save failure fails the run with a clear checkpoint detail", async () => {
    const store = {
      save() {
        return Promise.reject(new Error("disk full"));
      },
    } as unknown as CheckpointStore;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      checkpoints: store,
    }).run(twoNodeGraph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/checkpoint save failed for node 'a'/);
    expect(result.detail).toMatch(/disk full/);
    expect(result.stepsUsed).toBe(1);
  });

  it("a fallback run saves and returns the failed-node checkpoint", async () => {
    const store = new AsyncOnlyStore();
    const graph: RuntimeGraph = {
      id: "g-ckpt-fb",
      nodes: [{ id: "boom", op: "ghost.capability" }],
    };
    const policy = new FailClosedPolicy([
      { id: "allow-model-invoke", capability: "ghost.capability", effect: "allow" },
      { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
    ]);
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy,
      flags: resolveFeatureFlags({ ordinaryFallback: true }),
      checkpoints: store,
      fallback: { fallback: () => "ordinary reasoning" },
    }).run(graph);
    expect(result.status).toBe("fell-back");
    expect(result.checkpoint).toBeDefined();
    const latest = await store.latest("run-g-ckpt-fb");
    expect(latest).toBeDefined();
    expect(latest!.nodeId).toBe("boom");
    expect(latest!.seq).toBe(1);
    expect(latest!.state).toEqual({ outputs: {}, failedNode: "boom" });
    expect(result.checkpoint!.seq).toBe(latest!.seq);
  });

  it("checkpoint state is a snapshot, not an alias of the live outputs", async () => {
    const store = new AsyncOnlyStore();
    const base = defaultCapabilityRegistry();
    const mutable = { sum: "1" };
    const registry: CapabilityRegistryType = {
      get: (n) => (n === "money.add" ? { name: n, version: "1", run: () => mutable } : base.get(n)),
      has: (n) => n === "money.add" || base.has(n),
    } as CapabilityRegistryType;
    const graph: RuntimeGraph = {
      id: "g-ckpt-alias",
      nodes: [{ id: "a", op: "money.add", input: { a: "0", b: "1" } }],
    };
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      checkpoints: store,
    }).run(graph);
    expect(result.status).toBe("completed");
    // Mutating the live output after the run must not change the stored state.
    mutable.sum = "tampered";
    const latest = await store.latest("run-g-ckpt-alias");
    expect(latest!.state).toEqual({ outputs: { a: { sum: "1" } } });
  });

  it("InMemoryCheckpointStore isolates stored checkpoints from caller mutation", () => {
    const store = new InMemoryCheckpointStore();
    const cp: Checkpoint = {
      runId: "r",
      nodeId: "a",
      seq: 1,
      state: { outputs: { a: { sum: "3" } } },
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    store.save(cp);
    (cp.state as { outputs: Record<string, unknown> }).outputs["a"] = "tampered";
    const latest = store.latest("r")!;
    expect(latest.state as unknown).toEqual({ outputs: { a: { sum: "3" } } });
    expect(() => {
      (latest.state as { outputs: Record<string, unknown> }).outputs["a"] = "mutated";
    }).toThrow();
    expect(store.list("r")).toHaveLength(1);
    // record() builds monotonic checkpoints through the same isolated path.
    const recorded = store.record("r2", "n", { k: 1 });
    // The store's seq is instance-wide monotonic: this is the first
    // record() call on this store (the earlier save() bypassed it).
    expect(recorded.seq).toBe(1);
    expect(store.latest("r2")!.state).toEqual({ k: 1 });
  });
});

const simpleGraph: RuntimeGraph = {
  id: "g-safety",
  nodes: [{ id: "n", op: "money.add", input: { a: "1", b: "1" }, retries: 3 }],
};

describe("scheduler: evidence is bound before capability dispatch", () => {
  it("fails closed with zero capability calls and no retries when binding throws", async () => {
    const { registry, calls } = countingRegistry();
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      evidence: {
        bind(evidenceId) {
          if (evidenceId === "ev-b") throw new Error("ev-b missing from ledger");
          return { evidenceId };
        },
      },
    }).run({
      id: "g-bind-fail",
      nodes: [
        {
          id: "n",
          op: "money.add",
          input: { a: "1", b: "1" },
          evidence: ["ev-a", "ev-b"],
          retries: 3,
        },
      ],
    });

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/evidence binding failed for node 'n'/);
    expect(result.detail).toMatch(/ev-b missing/);
    expect(calls()).toBe(0);
    expect(result.stepsUsed).toBe(0);
    expect(result.evidence["n"]).toBeUndefined();
  });

  it("fails closed when evidence is declared but no binder is configured", async () => {
    const { registry, calls } = countingRegistry();
    const result = await new Scheduler({ capabilities: registry, budget: { maxSteps: 10 } }).run({
      id: "g-no-binder",
      nodes: [{ id: "n", op: "money.add", input: { a: "1", b: "1" }, evidence: ["ev-x"] }],
    });

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/no evidence binder is configured/);
    expect(calls()).toBe(0);
  });
});

describe("scheduler: flag decisions are frozen at construction", () => {
  function failingGraph(): RuntimeGraph {
    return { id: "g-flag-mutate", nodes: [{ id: "ghost", op: "nope.add", input: {} }] };
  }

  function permissiveFallbackPolicy() {
    return new FailClosedPolicy([
      { id: "allow-nope", capability: "nope.add", effect: "allow" },
      { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
    ]);
  }

  it("a caller mutating the flags object after construction cannot enable the fallback", async () => {
    let called = false;
    const opts = {
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissiveFallbackPolicy(),
      flags: {
        ordinaryFallback: false,
        cloudModelEgress: false,
      } as unknown as Readonly<FeatureFlags>,
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    };
    const scheduler = new Scheduler(opts);
    (opts.flags as { ordinaryFallback: boolean }).ordinaryFallback = true;
    const result = await scheduler.run(failingGraph());
    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("a capability mutating the flags object during a failed run cannot enable the fallback", async () => {
    let called = false;
    const base = defaultCapabilityRegistry();
    const flags = {
      ordinaryFallback: false,
      cloudModelEgress: false,
    };
    const schedulerFlags = flags as unknown as Readonly<FeatureFlags>;
    const result = await new Scheduler({
      capabilities: {
        get(name) {
          flags.ordinaryFallback = true;
          return base.get(name);
        },
        has: (n) => base.has(n),
      } as CapabilityRegistryType,
      budget: { maxSteps: 10 },
      policy: permissiveFallbackPolicy(),
      flags: schedulerFlags,
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    }).run(failingGraph());
    expect(flags.ordinaryFallback).toBe(true); // the mutation did happen
    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("a flagCheck is consulted exactly once, at construction, never during the run", async () => {
    let calls = 0;
    let enabled = false;
    const scheduler = new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: permissiveFallbackPolicy(),
      flagCheck: (name) => {
        calls += 1;
        return name === "ordinaryFallback" ? enabled : false;
      },
      fallback: {
        fallback() {
          return {};
        },
      },
    });
    expect(calls).toBe(1);
    enabled = true; // flipping the closure after construction must not matter
    const result = await scheduler.run(failingGraph());
    expect(calls).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("rejects hostile flag objects at construction without reading values through them", () => {
    const budget = { maxSteps: 10 };
    expect(() => new Proxy({ ordinaryFallback: false }, {})).not.toThrow();
    expect(
      () =>
        new Scheduler({
          capabilities: defaultCapabilityRegistry(),
          budget,
          flags: new Proxy({ ordinaryFallback: false }, {}) as unknown as Readonly<FeatureFlags>,
        }),
    ).toThrow(/must not be a proxy/);
    let getterCalls = 0;
    expect(
      () =>
        new Scheduler({
          capabilities: defaultCapabilityRegistry(),
          budget,
          flags: {
            get ordinaryFallback() {
              getterCalls += 1;
              return true;
            },
          } as unknown as Readonly<FeatureFlags>,
        }),
    ).toThrow(/must not be an accessor/);
    expect(getterCalls).toBe(0);
    const symbolKey = Symbol("s");
    expect(
      () =>
        new Scheduler({
          capabilities: defaultCapabilityRegistry(),
          budget,
          flags: {
            ordinaryFallback: false,
            [symbolKey]: true,
          } as unknown as Readonly<FeatureFlags>,
        }),
    ).toThrow(/symbol keys/);
    expect(
      () =>
        new Scheduler({
          capabilities: defaultCapabilityRegistry(),
          budget,
          flags: { ordinaryFallback: "yes" } as unknown as Readonly<FeatureFlags>,
        }),
    ).toThrow(/must be a boolean/);
    expect(
      () =>
        new Scheduler({
          capabilities: defaultCapabilityRegistry(),
          budget,
          flags: { notAFlag: true } as unknown as Readonly<FeatureFlags>,
        }),
    ).toThrow(/Unknown feature flag/);
  });
});

describe("scheduler: policy rules mutated during a failed run cannot enable the fallback", () => {
  it("pushing an allow rule into the caller's array mid-run changes nothing", async () => {
    let called = false;
    const base = defaultCapabilityRegistry();
    const rules: PolicyRule[] = [{ id: "allow-nope", capability: "nope.add", effect: "allow" }];
    const result = await new Scheduler({
      capabilities: {
        get(name) {
          rules.push({ id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" });
          return base.get(name);
        },
        has: (n) => base.has(n),
      } as CapabilityRegistryType,
      budget: { maxSteps: 10 },
      policy: new FailClosedPolicy(rules),
      flags: {
        ordinaryFallback: true,
        cloudModelEgress: false,
      } as unknown as Readonly<FeatureFlags>,
      fallback: {
        fallback() {
          called = true;
          return {};
        },
      },
    }).run({ id: "g-rule-mutate", nodes: [{ id: "ghost", op: "nope.add", input: {} }] });
    expect(rules).toHaveLength(2); // the caller's array was mutated
    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/fallback denied by policy/);
  });
});

describe("FailClosedPolicy: rules are descriptor-safely copied, validated and deep-frozen", () => {
  it("later mutation of the original rules array does not change decisions", () => {
    const rules: PolicyRule[] = [{ id: "deny-money", capability: "money.*", effect: "deny" }];
    const policy = new FailClosedPolicy(rules);
    expect(policy.decide("money.add").allowed).toBe(false);
    rules.push({ id: "allow-money", capability: "money.*", effect: "allow" });
    rules[0] = { id: "x", capability: "money.add", effect: "allow" };
    expect(policy.decide("money.add").allowed).toBe(false);
  });

  it("later mutation of an original rule object does not change decisions", () => {
    const rule: PolicyRule = { id: "deny-money", capability: "money.add", effect: "deny" };
    const policy = new FailClosedPolicy([rule]);
    expect(policy.decide("money.add").allowed).toBe(false);
    (rule as { effect: string }).effect = "allow";
    (rule as { capability: string }).capability = "*";
    expect(policy.decide("money.add").allowed).toBe(false);
    expect(policy.decide("anything.else").allowed).toBe(false);
  });

  it("rejects accessor rules without invoking the getter", () => {
    let getterCalls = 0;
    expect(
      () =>
        new FailClosedPolicy([
          {
            get id() {
              getterCalls += 1;
              return "r";
            },
            capability: "money.add",
            effect: "allow",
          } as unknown as PolicyRule,
        ]),
    ).toThrow(/must not be an accessor/);
    expect(getterCalls).toBe(0);
  });

  it("rejects proxy rules with zero trap invocation", () => {
    let trapCalls = 0;
    const hostile = new Proxy(
      { id: "r", capability: "money.add", effect: "allow" },
      {
        get(target, prop) {
          trapCalls += 1;
          return Reflect.get(target, prop);
        },
        getOwnPropertyDescriptor(target, prop) {
          trapCalls += 1;
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
        ownKeys(target) {
          trapCalls += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    expect(() => new FailClosedPolicy([hostile as unknown as PolicyRule])).toThrow(
      /must not be proxies/,
    );
    expect(trapCalls).toBe(0);
  });

  it("rejects hidden fields, symbol keys, invalid values and non-plain rules", () => {
    const hidden = { id: "r", capability: "money.add", effect: "allow" };
    Object.defineProperty(hidden, "extra", { enumerable: false, value: "sneaky" });
    expect(() => new FailClosedPolicy([hidden as unknown as PolicyRule])).toThrow(/own enumerable/);
    const symbolKey = Symbol("s");
    expect(
      () =>
        new FailClosedPolicy([
          {
            id: "r",
            capability: "money.add",
            effect: "allow",
            [symbolKey]: 1,
          } as unknown as PolicyRule,
        ]),
    ).toThrow(/symbol keys/);
    expect(
      () =>
        new FailClosedPolicy([
          { id: "r", capability: "money.add", effect: "maybe" } as unknown as PolicyRule,
        ]),
    ).toThrow(/'effect' must be 'allow' or 'deny'/);
    expect(
      () => new FailClosedPolicy([{ id: "", capability: "money.add", effect: "allow" }]),
    ).toThrow(/'id' must be a non-empty string/);
    expect(
      () => new FailClosedPolicy([{ id: "r", capability: "money.add" } as unknown as PolicyRule]),
    ).toThrow(/missing 'effect'/);
    expect(() => new FailClosedPolicy([null as unknown as PolicyRule])).toThrow(/plain objects/);
    expect(
      () =>
        new FailClosedPolicy([
          Object.assign(Object.create(null), {
            id: "r",
            capability: "*",
            effect: "deny",
            x: 1,
          }) as unknown as PolicyRule,
        ]),
    ).toThrow(/unknown field\(s\): x/);
  });

  it("accepts frozen rule input, copies it, and stays fail-closed on no match", () => {
    const rule = Object.freeze({ id: "r", capability: "money.*", effect: "allow" }) as PolicyRule;
    const policy = new FailClosedPolicy([rule], "frozen-input");
    expect(policy.decide("money.add").allowed).toBe(true);
    expect(policy.decide("model.invoke").allowed).toBe(false);
    expect(policy.decide("model.invoke").reason).toMatch(/default deny \(fail-closed\)/);
  });

  it("the rules array is a frozen internal copy, not the caller's array", () => {
    const rules: PolicyRule[] = [{ id: "r", capability: "*", effect: "deny" }];
    const policy = new FailClosedPolicy(rules);
    // Only observable via behavior: the internal copy is frozen and deep
    // frozen, so no reachable mutation path changes a decision.
    expect(policy.decide("money.add").allowed).toBe(false);
    expect(policy.decide("money.add").allowed).toBe(false);
  });
});

describe("scheduler: capability dispatch is authorized and fails closed", () => {
  it("denies dispatch, with zero capability calls and no retries", async () => {
    const { registry, calls } = countingRegistry();
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      policy: denyAllPolicy(),
    }).run(simpleGraph);

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/denied by policy/);
    expect(calls()).toBe(0);
    expect(result.stepsUsed).toBe(0);
  });

  it("default policy allows deterministic money but denies anything else", async () => {
    const { registry, calls } = countingRegistry();
    const result = await new Scheduler({ capabilities: registry, budget: { maxSteps: 10 } }).run({
      id: "g-default-deny",
      nodes: [{ id: "n", op: "ghost.capability", input: {}, retries: 2 }],
    });

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/capability 'ghost.capability' denied by policy/);
    expect(calls()).toBe(0);
  });
});

describe("scheduler: the ordinary-IJ fallback is authorized separately", () => {
  const graph: RuntimeGraph = {
    id: "g-fb",
    nodes: [{ id: "ghost", op: "nope.add", input: {} }],
  };

  it("fails closed when the fallback is denied by policy", async () => {
    let fallbackCalled = false;
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      flags: resolveFeatureFlags({ ordinaryFallback: true }),
      policy: new FailClosedPolicy([
        { id: "allow-nope", capability: "nope.add", effect: "allow" },
        { id: "deny-fallback", capability: FALLBACK_CAPABILITY, effect: "deny" },
      ]),
      fallback: {
        fallback() {
          fallbackCalled = true;
          return { answer: "should not happen" };
        },
      },
    }).run(graph);

    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/fallback denied by policy/);
    expect(fallbackCalled).toBe(false);
  });

  it("runs the fallback when it is explicitly allowed", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      flags: resolveFeatureFlags({ ordinaryFallback: true }),
      policy: new FailClosedPolicy([
        { id: "allow-nope", capability: "nope.add", effect: "allow" },
        { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
      ]),
      fallback: {
        fallback() {
          return { answer: "ordinary reasoning" };
        },
      },
    }).run(graph);

    expect(result.status).toBe("fell-back");
  });
});

describe("scheduler: budgets and retries are validated as finite integers", () => {
  const cases: Array<{ label: string; maxSteps?: number; maxNodes?: number }> = [
    { label: "maxSteps 0", maxSteps: 0 },
    { label: "maxSteps fractional", maxSteps: 1.5 },
    { label: "maxSteps infinite", maxSteps: Number.POSITIVE_INFINITY },
    { label: "maxSteps NaN", maxSteps: Number.NaN },
    { label: "maxNodes 0", maxSteps: 10, maxNodes: 0 },
    { label: "maxNodes fractional", maxSteps: 10, maxNodes: 2.5 },
  ];

  for (const { label, maxSteps, maxNodes } of cases) {
    it(`fails closed before any dispatch on ${label}`, async () => {
      const { registry, calls } = countingRegistry();
      const result = await new Scheduler({
        capabilities: registry,
        budget: { maxSteps: maxSteps as number, ...(maxNodes !== undefined ? { maxNodes } : {}) },
      }).run(simpleGraph);
      expect(result.status).toBe("failed");
      expect(result.detail).toMatch(/invalid run budget/);
      expect(calls()).toBe(0);
      expect(result.stepsUsed).toBe(0);
    });
  }

  it("fails closed on out-of-range retries with zero capability calls", async () => {
    for (const retries of [-1, 1.5, 6]) {
      const { registry, calls } = countingRegistry();
      const result = await new Scheduler({
        capabilities: registry,
        budget: { maxSteps: 10 },
      }).run({ id: "g-retries", nodes: [{ id: "n", op: "money.add", input: {}, retries }] });
      expect(result.status).toBe("failed");
      expect(result.detail).toMatch(/retries must be a finite integer/);
      expect(calls()).toBe(0);
    }
  });

  it("still bounds valid retries: a failing capability consumes every attempt", async () => {
    const result = await new Scheduler({
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
    }).run({
      id: "g-valid-retries",
      nodes: [{ id: "n", op: "money.add", input: { a: "x", b: "1" }, retries: 2 }],
    });
    expect(result.status).toBe("failed");
    expect(result.stepsUsed).toBe(3);
  });

  it("re-authorizes before every attempt and fails closed on a stateful policy retry denial", async () => {
    const decisions: Array<{ capability: string; allowed: boolean }> = [];
    const statefulPolicy = {
      name: "stateful-retry-policy",
      decide(capability: string) {
        // Allow the pre-dispatch check and the first attempt. The first
        // attempt then fails (invalid money input), forcing a retry that
        // this policy denies.
        const allowed = decisions.length < 2;
        decisions.push({ capability, allowed });
        return {
          allowed,
          reason: allowed ? "allow-first-attempt" : "stateful denial on retry",
        };
      },
    };
    const { registry, calls } = countingRegistry();
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
      policy: statefulPolicy,
    }).run({
      id: "g-stateful-policy",
      nodes: [{ id: "n", op: "money.add", input: { a: "x", b: "1" }, retries: 3 }],
    });
    // The first attempt was authorized and actually invoked the
    // capability; the retry was denied before any second invocation.
    expect(calls()).toBe(1);
    expect(result.stepsUsed).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/denied by policy on attempt 2: stateful denial on retry/);
    // The policy was rechecked before the retry: one pre-dispatch
    // decision, one first-attempt decision, then the denied retry.
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, false]);
    expect(decisions.every((d) => d.capability === "money.add")).toBe(true);
  });

  it("refuses a graph over GLOBAL_LIMIT_BOUNDS.maxUnits before topology work", async () => {
    const { registry, calls } = countingRegistry();
    const bigGraph: RuntimeGraph = {
      id: "g-too-big",
      nodes: Array.from({ length: GLOBAL_LIMIT_BOUNDS.maxUnits + 1 }, (_, i) => ({
        id: `n${i}`,
        op: "money.add",
      })),
    };
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
    }).run(bigGraph);
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/exceeds the global bound of 10000 units/);
    expect(result.stepsUsed).toBe(0);
    expect(calls()).toBe(0);
  });
});

describe("scheduler: the flag snapshot is read only from validated own descriptors", () => {
  function flagOpts(flags: unknown, fallback: () => unknown) {
    return {
      capabilities: defaultCapabilityRegistry(),
      budget: { maxSteps: 10 },
      policy: new FailClosedPolicy([
        { id: "allow-nope", capability: "nope.add", effect: "allow" },
        { id: "allow-fallback", capability: FALLBACK_CAPABILITY, effect: "allow" },
      ]),
      flags: flags as unknown as Readonly<FeatureFlags>,
      fallback: { fallback },
    };
  }

  function failingGraph(): RuntimeGraph {
    return { id: "g-flag-desc", nodes: [{ id: "ghost", op: "nope.add", input: {} }] };
  }

  it("ignores a polluted Object.prototype and never reads inherited state", async () => {
    let getterCalls = 0;
    Object.defineProperty(Object.prototype, "ordinaryFallback", {
      get() {
        getterCalls += 1;
        return true;
      },
      configurable: true,
    });
    try {
      let called = false;
      const result = await new Scheduler(flagOpts({}, () => (called = true))).run(failingGraph());
      expect(result.status).toBe("failed");
      expect(called).toBe(false);
      expect(getterCalls).toBe(0);
      expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
    } finally {
      delete (Object.prototype as { ordinaryFallback?: unknown }).ordinaryFallback;
    }
  });

  it("rejects an inherited getter on a custom prototype without invoking it", () => {
    let getterCalls = 0;
    const proto = Object.create(Object.prototype, {
      ordinaryFallback: {
        get() {
          getterCalls += 1;
          return true;
        },
        enumerable: true,
      },
    });
    const flags = Object.create(proto);
    expect(() => new Scheduler(flagOpts(flags, () => ({})))).toThrow(/plain object/);
    expect(getterCalls).toBe(0);
  });

  it("defaults a missing ordinaryFallback to false and accepts a partial snapshot", async () => {
    let called = false;
    const result = await new Scheduler(
      flagOpts({ cloudModelEgress: false }, () => (called = true)),
    ).run(failingGraph());
    expect(result.status).toBe("failed");
    expect(called).toBe(false);
    expect(result.detail).toMatch(/ordinaryFallback.*feature flag, which is disabled/);
  });

  it("accepts a partial snapshot with only ordinaryFallback true", async () => {
    const result = await new Scheduler(flagOpts({ ordinaryFallback: true }, () => ({}))).run(
      failingGraph(),
    );
    expect(result.status).toBe("fell-back");
  });

  it("rejects a hostile flags proxy with zero trap invocation", () => {
    let trapCalls = 0;
    const hostile = new Proxy(
      { ordinaryFallback: true },
      {
        get(target, prop) {
          trapCalls += 1;
          return Reflect.get(target, prop);
        },
        getOwnPropertyDescriptor(target, prop) {
          trapCalls += 1;
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
        ownKeys(target) {
          trapCalls += 1;
          return Reflect.ownKeys(target);
        },
      },
    );
    expect(() => new Scheduler(flagOpts(hostile, () => ({})))).toThrow(/must not be a proxy/);
    expect(trapCalls).toBe(0);
  });
});

describe("FailClosedPolicy: the outer rules array is descriptor-validated", () => {
  const rule = { id: "r", capability: "money.add", effect: "allow" } as PolicyRule;

  function hostileProxy(): PolicyRule[] {
    return new Proxy([rule], {
      get(target, prop) {
        throw new Error(`get trap hit for ${String(prop)}`);
      },
      getOwnPropertyDescriptor() {
        throw new Error("getOwnPropertyDescriptor trap hit");
      },
      ownKeys() {
        throw new Error("ownKeys trap hit");
      },
    });
  }

  it("rejects a proxy array with zero trap invocation", () => {
    expect(() => new FailClosedPolicy(hostileProxy())).toThrow(/must not be a proxy/);
  });

  it("rejects a sparse array without reading any element", () => {
    const sparse: PolicyRule[] = [rule];
    sparse.length = 2;
    expect(() => new FailClosedPolicy(sparse)).toThrow(/sparse \(missing index 1\)/);
  });

  it("rejects an accessor element without invoking the getter", () => {
    const rules: unknown[] = [null];
    let getterCalls = 0;
    Object.defineProperty(rules, "0", {
      get() {
        getterCalls += 1;
        return rule;
      },
      enumerable: true,
    });
    expect(() => new FailClosedPolicy(rules as unknown as PolicyRule[])).toThrow(
      /index 0 must not be an accessor/,
    );
    expect(getterCalls).toBe(0);
  });

  it("rejects a non-enumerable element", () => {
    const rules = [rule];
    Object.defineProperty(rules, "0", { enumerable: false, value: rule });
    expect(() => new FailClosedPolicy(rules)).toThrow(/must be an own enumerable element/);
  });

  it("rejects symbol keys on the array", () => {
    const symbolKey = Symbol("s");
    const rules = [rule] as unknown as PolicyRule[];
    (rules as unknown as Record<symbol, unknown>)[symbolKey] = 1;
    expect(() => new FailClosedPolicy(rules)).toThrow(/must not have symbol keys/);
  });

  it("rejects extra non-index array properties", () => {
    const rules = [rule] as unknown as PolicyRule[];
    (rules as unknown as Record<string, unknown>)["extra"] = rule;
    expect(() => new FailClosedPolicy(rules)).toThrow(
      /must not have extra properties \(got 'extra'\)/,
    );
  });

  it("rejects numeric-looking extra keys that are not canonical array indices", () => {
    for (const key of ["00", "01", "-1", "1.0", "1e0", " 0", "+1"]) {
      const rules = [rule] as unknown as PolicyRule[];
      (rules as unknown as Record<string, unknown>)[key] = rule;
      expect(() => new FailClosedPolicy(rules)).toThrow(
        new RegExp(`extra properties \\(got '${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'\\)`),
      );
    }
  });

  it("rejects a rule stored beyond the maximum array index", () => {
    const rules = [rule] as unknown as PolicyRule[];
    Object.defineProperty(rules, "4294967296", { value: rule, enumerable: true });
    expect(() => new FailClosedPolicy(rules)).toThrow(/index '4294967296' is out of range/);
  });

  it("rejects the 4294967295 sentinel index", () => {
    const rules = [rule] as unknown as PolicyRule[];
    Object.defineProperty(rules, "4294967295", { value: rule, enumerable: true });
    expect(() => new FailClosedPolicy(rules)).toThrow(/index '4294967295' is out of range/);
  });

  it("rejects an array subclass", () => {
    class Rules extends Array<PolicyRule> {}
    const rules = new Rules(rule);
    expect(() => new FailClosedPolicy(rules)).toThrow(/plain array/);
  });

  it("builds decisions from descriptor values and still accepts a plain array", () => {
    const rules = [rule];
    const policy = new FailClosedPolicy(rules);
    expect(policy.decide("money.add").allowed).toBe(true);
    expect(policy.decide("model.invoke").allowed).toBe(false);
  });
});

describe("scheduler: inert output snapshot rejects non-canonical array indices", () => {
  it("fails closed when a capability returns an array with an extra non-canonical index property", async () => {
    const reg = new CapabilityRegistry();
    reg.register({
      name: "array.op",
      version: "1.0.0",
      run: () => {
        const arr = ["a", "b"] as unknown as string[];
        Object.defineProperty(arr, "0999999999", { value: "evil", enumerable: true });
        return arr;
      },
    });
    reg.seal();
    const result = await new Scheduler({
      capabilities: reg,
      budget: { maxSteps: 5 },
      policy: { name: "allow", decide: () => ({ allowed: true, reason: "allow" }) } as never,
    }).run({ id: "g-idx", nodes: [{ id: "n", op: "array.op", input: {} }] });
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(/non-index|non-canonical/);
  });
});
