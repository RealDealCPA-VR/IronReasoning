/**
 * Bounded deterministic DAG scheduler.
 *
 * Executes a compiled graph with:
 *  - deterministic node ordering (stable topological order)
 *  - evidence bound BEFORE any capability is dispatched; a node that
 *    declares evidence with no binder, or whose binding fails, fails
 *    closed with zero capability calls and no retries
 *  - policy authorization at every capability dispatch attempt (including
 *    each retry) and at the ordinary-IJ fallback; a denial fails closed.
 *    A stateful policy that denies a later retry aborts the run mid-node.
 *  - graph permission grants (closed vocabulary): a model-execution op
 *    runs only when the graph declared the corresponding permission;
 *    otherwise the run fails closed before the op is invoked.
 *  - per-node retries with a fixed backoff counter (no wall-clock waits);
 *    retries are bounded and NOT assumed safe for non-idempotent effects
 *  - a hard step budget and node budget (finite integers, validated)
 *  - an emergency stop token checked between executions. This is a
 *    cooperative check only: it is not active cancellation of in-flight
 *    work, and there is no durable recovery -- checkpoints are
 *    best-effort records, not a resumable journal.
 *  - an ordinary-IJ fallback hook when the graph path fails; the
 *    fallback is authorized only when BOTH the `ordinaryFallback`
 *    feature flag is explicitly enabled AND policy allows it. Default
 *    flags keep the fallback disabled.
 *
 * The scheduler accepts the plain graph shape produced by the compiler;
 * it never inspects network, filesystem or model state itself.
 */
import { types } from "node:util";
import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
import {
  DEFAULT_FEATURE_FLAGS,
  isFeatureFlagName,
  type FeatureFlagName,
  type FeatureFlags,
} from "../config/feature-flags.js";
import { FailClosedPolicy, type Policy, type PolicyRule } from "../policy/index.js";
import { isModelLikeTool, isModelTool, requiredPermissionForTool } from "../domain/permissions.js";
import type { CompiledGraph } from "../compiler/compile.js";
import { compiledGraphToRuntimeGraph, type CompiledRuntimeGraph } from "./compiled-graph.js";
import type { CapabilityRegistry } from "./capabilities.js";
import type { Checkpoint, CheckpointStore } from "./checkpoint.js";

export interface RuntimeNode {
  readonly id: string;
  /** Capability to invoke, if any. */
  readonly op?: string;
  /**
   * Capabilities this node is explicitly authorized to invoke, as lowered
   * from the compiled artifact's per-node requiredCapabilities (which the
   * compiler stamps with the node's own op). Used only by the compiled
   * path: an operation outside the closed TOOL_PERMISSIONS vocabulary is
   * executed there only when it is explicitly granted by the artifact;
   * the raw path is policy-governed instead.
   */
  readonly requiredCapabilities?: readonly string[];
  readonly dependsOn?: readonly string[];
  /** Static input passed to the capability. */
  readonly input?: unknown;
  /** Evidence ids this node's conclusion must bind to. */
  readonly evidence?: readonly string[];
  readonly retries?: number;
}

export interface RuntimeGraph {
  readonly id: string;
  readonly nodes: readonly RuntimeNode[];
}

export interface RunBudget {
  /** Maximum total node executions (including retries). Must be a finite integer >= 1. */
  readonly maxSteps: number;
  /** Maximum distinct nodes executed. Must be a finite integer >= 1 when supplied. */
  readonly maxNodes?: number;
}

/** Evidence binding: resolve evidence ids to records at run time. */
export interface EvidenceBinder {
  bind(evidenceId: string, nodeId: string): unknown;
}

/** Emergency stop: cooperative, checked between every execution. */
export interface EmergencyStop {
  isStopped(): boolean;
  reason(): string | undefined;
}

export class StopToken implements EmergencyStop {
  private stopped = false;
  private why: string | undefined;
  stop(reason: string): void {
    this.stopped = true;
    this.why = reason;
  }
  isStopped(): boolean {
    return this.stopped;
  }
  reason(): string | undefined {
    return this.why;
  }
}

/** Pseudo-capability name used to authorize the ordinary-IJ fallback. */
export const FALLBACK_CAPABILITY = "ordinary.fallback";

/** Fallback when the graph path cannot complete. */
export interface OrdinaryIJFallback {
  fallback(graph: RuntimeGraph, failure: string): unknown;
}

export type RunStatus = "completed" | "budget-exhausted" | "stopped" | "failed" | "fell-back";

export interface RunResult {
  readonly status: RunStatus;
  readonly runId: string;
  /** Node id -> output. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** Node id -> bound evidence records. */
  readonly evidence: Readonly<Record<string, readonly unknown[]>>;
  readonly stepsUsed: number;
  readonly detail?: string;
  readonly checkpoint?: Checkpoint;
  /** Result returned by the ordinary-IJ fallback, when one was invoked. */
  readonly fallbackResult?: unknown;
}

export interface SchedulerOptions {
  readonly capabilities: CapabilityRegistry;
  readonly budget: RunBudget;
  /** Authorization consulted at every dispatch and at the fallback. */
  readonly policy?: Policy;
  /**
   * Graph-level permission grants (the closed vocabulary of
   * schemas/graph.schema.json). A model-execution node (an op that maps to
   * a model permission, e.g. "local-model:inference") is executed ONLY when
   * the corresponding permission is declared here; anything else fails
   * closed before the op is invoked, including on every retry. Defaults to
   * no grants: model execution is refused unless the permission set
   * explicitly allows it. Non-model ops are unaffected and remain governed
   * by the policy, even when the op name maps to a non-model permission
   * (deterministic built-ins are policy-governed on this legacy path).
   *
   * LEGACY, raw `run()` path only. A compiled artifact executed through
   * `runCompiled` carries its own permission grants inside the
   * content-hashed artifact, and THOSE govern the run: this option is
   * ignored on the compiled path, so authorization never rests on
   * scheduler-wide ambient authority.
   */
  readonly graphPermissions?: readonly string[];
  /**
   * Feature flags consulted for flag-gated behavior (currently the
   * ordinary-IJ fallback). Snapshot and validated once at construction;
   * later mutation of the caller's object has no effect. Defaults to
   * DEFAULT_FEATURE_FLAGS, which keeps the fallback disabled. Ignored
   * when `flagCheck` is supplied.
   */
  readonly flags?: Readonly<FeatureFlags>;
  /**
   * Narrow flag check; takes precedence over `flags` when both are
   * supplied. It is caller code, so it is invoked exactly once, at
   * construction, and the resulting decision is frozen for the lifetime
   * of the scheduler. It is never invoked during graph execution: return
   * false to fail closed.
   */
  readonly flagCheck?: (name: FeatureFlagName) => boolean;
  readonly evidence?: EvidenceBinder;
  readonly checkpoints?: CheckpointStore;
  readonly stop?: EmergencyStop;
  readonly fallback?: OrdinaryIJFallback;
  /** Stable id prefix for runs. */
  readonly runId?: string;
}

/**
 * Default scheduler policy. Fail-closed: only the deterministic money
 * capabilities are allowed; everything else, including the ordinary-IJ
 * fallback, is denied. Pass an explicit Policy to narrow or deny these.
 * The ordinary-IJ fallback additionally requires the `ordinaryFallback`
 * feature flag to be enabled; policy alone is never sufficient.
 */
export function defaultSchedulerPolicy(): Policy {
  const rules: PolicyRule[] = [
    {
      id: "allow-deterministic-money",
      capability: "money.*",
      effect: "allow",
      description: "deterministic money capabilities are allowed by default",
    },
  ];
  return new FailClosedPolicy(rules, "scheduler-default-policy");
}

/**
 * Descriptor-safe validation of a caller-supplied flags object. Rejects
 * proxies, accessor properties, hidden non-enumerable properties, symbol
 * keys, unknown flag names and non-boolean values without ever invoking a
 * getter or proxy trap, then returns the fallback decision. Nothing is
 * mutated; the caller's object is only read here, at construction.
 *
 * The decision is taken exclusively from validated own data descriptors:
 * the original object is never indexed or destructured, so a polluted
 * `Object.prototype` or any inherited property can neither be read nor
 * run code. A flag missing from the snapshot defaults to false.
 */
function validatedFallbackFlag(flags: Readonly<FeatureFlags>): boolean {
  if (flags === null || typeof flags !== "object") {
    throw new TypeError("flags must be an object");
  }
  if (types.isProxy(flags)) {
    throw new TypeError("flags must not be a proxy");
  }
  const proto = Object.getPrototypeOf(flags);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("flags must be a plain object");
  }
  let ordinaryFallback = false;
  for (const key of Reflect.ownKeys(flags)) {
    if (typeof key !== "string") {
      throw new TypeError(`flags must not have symbol keys (got ${String(key)})`);
    }
    const d = Object.getOwnPropertyDescriptor(flags, key);
    if (!d || !d.enumerable) {
      throw new TypeError(`flag '${key}' must be an own enumerable property`);
    }
    if (d.get !== undefined || d.set !== undefined) {
      throw new TypeError(`flag '${key}' must not be an accessor`);
    }
    if (!isFeatureFlagName(key)) {
      throw new TypeError(`Unknown feature flag: ${key}`);
    }
    if (typeof d.value !== "boolean") {
      throw new TypeError(`Feature flag ${key} must be a boolean`);
    }
    if (key === "ordinaryFallback") {
      ordinaryFallback = d.value;
    }
  }
  return ordinaryFallback === true;
}

/** Deterministic topological order (stable by node id among ready nodes). */
export function topoOrder(nodes: readonly RuntimeNode[]): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    indeg.set(n.id, 0);
  }
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      if (!byId.has(d)) throw new Error(`node ${n.id} depends on unknown node ${d}`);
      indeg.set(n.id, (indeg.get(n.id) ?? 0) + 1);
      (dependents.get(d) ?? dependents.set(d, []).get(d)!).push(n.id);
    }
  }
  const ready = nodes
    .filter((n) => (indeg.get(n.id) ?? 0) === 0)
    .map((n) => n.id)
    .sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const dep of dependents.get(id) ?? []) {
      const left = (indeg.get(dep) ?? 0) - 1;
      indeg.set(dep, left);
      if (left === 0) {
        ready.push(dep);
        ready.sort();
      }
    }
  }
  if (order.length !== nodes.length) throw new Error("graph contains a cycle");
  return order;
}

function budgetError(value: number, label: string): string | null {
  if (!Number.isInteger(value) || value < 1) {
    return `${label} must be a finite integer >= 1 (got ${String(value)})`;
  }
  return null;
}

function graphError(graph: RuntimeGraph): string | null {
  if (graph === null || typeof graph !== "object") {
    return "graph must be an object";
  }
  if (typeof graph.id !== "string" || graph.id.length === 0) {
    return "graph.id must be a non-empty string";
  }
  if (!Array.isArray(graph.nodes)) {
    return "graph.nodes must be an array";
  }
  const seen = new Set<string>();
  for (const node of graph.nodes) {
    if (node === null || typeof node !== "object") {
      return "every node must be an object";
    }
    if (typeof node.id !== "string" || node.id.length === 0) {
      return "every node must have a non-empty string id";
    }
    if (seen.has(node.id)) {
      return `duplicate node id '${node.id}'`;
    }
    seen.add(node.id);
  }
  return null;
}

function retriesError(node: RuntimeNode): string | null {
  const r = node.retries;
  if (r === undefined) return null;
  if (!Number.isInteger(r) || r < 0 || r > GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit) {
    return (
      `node '${node.id}' retries must be a finite integer between 0 and ` +
      `${GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit} (got ${String(r)})`
    );
  }
  return null;
}

/** Hard bounds for a capability output snapshot: a hostile or runaway
 * output cannot blow the stack or the heap before it is refused. */
const OUTPUT_MAX_DEPTH = 64;
const OUTPUT_MAX_PROPERTIES = 100_000;
const OUTPUT_MAX_ARRAY_LENGTH = 100_000;

/**
 * Validates a capability OUTPUT as inert plain data and returns a deep
 * snapshot copy of it. Descriptor-safe: the output is inspected only via
 * Object.getOwnPropertyDescriptor / getOwnPropertyNames /
 * getOwnPropertySymbols / getPrototypeOf / types.isProxy, so no getter,
 * setter or Proxy trap ever executes and no user code runs before a
 * checkpoint or fallback structuredClone sees the value. Rejected
 * fail-closed: a Proxy at any depth, an accessor property, a function or
 * a symbol value, symbol-keyed properties, non-enumerable or
 * non-configurable-unusual hidden state, a non-plain prototype, a cycle,
 * and anything exceeding the hard bounds. Cycles are refused (no runtime
 * contract requires them in outputs) rather than silently cloned.
 *
 * Called inside the execution try-block: a refusal becomes a fail-closed
 * node failure, and the node's output is never stored, so neither the
 * post-node checkpoint's structuredClone, nor the fallback checkpoint's,
 * nor downstream input resolution can ever clone attacker code.
 */
function inertOutputSnapshot(
  nodeId: string,
  value: unknown,
  seen: Set<object>,
  depth: number,
  counter: { properties: number },
): unknown {
  if (value === null) return null;
  const t = typeof value;
  if (t !== "object") {
    if (t === "function") {
      throw new Error(`node '${nodeId}' returned a function output; refusing (fail-closed)`);
    }
    if (t === "symbol") {
      throw new Error(`node '${nodeId}' returned a symbol output; refusing (fail-closed)`);
    }
    return value;
  }
  if (types.isProxy(value)) {
    throw new Error(`node '${nodeId}' returned a Proxy output; refusing (fail-closed)`);
  }
  const obj = value as object;
  if (seen.has(obj)) {
    throw new Error(`node '${nodeId}' returned a cyclic output; refusing (fail-closed)`);
  }
  if (depth > OUTPUT_MAX_DEPTH) {
    throw new Error(`node '${nodeId}' returned an output exceeding the depth bound; refusing`);
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    throw new Error(
      `node '${nodeId}' returned a non-plain output (custom prototype); refusing (fail-closed)`,
    );
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    throw new Error(
      `node '${nodeId}' returned an output with symbol-keyed properties; refusing (fail-closed)`,
    );
  }
  const isArray = Array.isArray(obj);
  let arrayLen = 0;
  if (isArray) {
    const len = Object.getOwnPropertyDescriptor(obj, "length");
    if (
      len === undefined ||
      len.get !== undefined ||
      len.set !== undefined ||
      !Number.isSafeInteger(len.value) ||
      (len.value as number) < 0 ||
      (len.value as number) > OUTPUT_MAX_ARRAY_LENGTH
    ) {
      throw new Error(
        `node '${nodeId}' returned an output with an invalid or unbounded array length; ` +
          "refusing (fail-closed)",
      );
    }
    arrayLen = len.value as number;
  }
  const names = Object.getOwnPropertyNames(obj);
  if ((counter.properties += names.length) > OUTPUT_MAX_PROPERTIES) {
    throw new Error(`node '${nodeId}' returned an output exceeding the property bound; refusing`);
  }
  seen.add(obj);
  if (isArray) {
    const copy: unknown[] = new Array(arrayLen);
    for (const name of names) {
      if (name === "length") continue;
      if (!/^[0-9]+$/.test(name)) {
        throw new Error(
          `node '${nodeId}' returned an output with a non-index property '${name}'; ` +
            "refusing (fail-closed)",
        );
      }
      const idx = Number(name);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= arrayLen || String(idx) !== name) {
        throw new Error(
          `node '${nodeId}' returned an output with a non-canonical index property '${name}'; ` +
            "refusing (fail-closed)",
        );
      }
      const d = Object.getOwnPropertyDescriptor(obj, name);
      if (d === undefined) continue; // hole
      if (d.get !== undefined || d.set !== undefined) {
        throw new Error(
          `node '${nodeId}' returned an output with an accessor property '${name}'; ` +
            "refusing (fail-closed)",
        );
      }
      if (!d.enumerable) {
        throw new Error(
          `node '${nodeId}' returned an output with a non-enumerable property '${name}'; ` +
            "refusing (fail-closed)",
        );
      }
      copy[idx] = inertOutputSnapshot(nodeId, d.value, seen, depth + 1, counter);
    }
    return copy;
  }
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(obj, name);
    if (d === undefined) continue;
    if (d.get !== undefined || d.set !== undefined) {
      throw new Error(
        `node '${nodeId}' returned an output with an accessor property '${name}'; ` +
          "refusing (fail-closed)",
      );
    }
    if (!d.enumerable) {
      throw new Error(
        `node '${nodeId}' returned an output with a non-enumerable property '${name}'; ` +
          "refusing (fail-closed)",
      );
    }
    copy[name] = inertOutputSnapshot(nodeId, d.value, seen, depth + 1, counter);
  }
  return copy;
}

/** Entry point: validates and snapshots a capability output. */
function snapshotInertOutput(nodeId: string, value: unknown): unknown {
  return inertOutputSnapshot(nodeId, value, new Set(), 0, { properties: 0 });
}

export class Scheduler {
  /**
   * Frozen construction-time decision for the ordinary-IJ fallback flag.
   * Computed once from `flagCheck` (called exactly once, before any graph
   * execution) or from a validated snapshot of `flags`; never re-read
   * afterwards, so neither a caller nor a capability can flip it during a
   * run.
   */
  private readonly fallbackAllowedByFlags: boolean;

  constructor(private readonly opts: SchedulerOptions) {
    if (opts.flagCheck !== undefined) {
      if (typeof opts.flagCheck !== "function") {
        throw new TypeError("flagCheck must be a function");
      }
      this.fallbackAllowedByFlags = opts.flagCheck("ordinaryFallback") === true;
    } else if (opts.flags !== undefined) {
      this.fallbackAllowedByFlags = validatedFallbackFlag(opts.flags);
    } else {
      this.fallbackAllowedByFlags = DEFAULT_FEATURE_FLAGS.ordinaryFallback;
    }
  }

  /**
   * Executes a plain runtime graph. The compiled-artifact entry point is
   * `runCompiled`, which lowers a CompiledGraph and supplies its per-node
   * input resolver here.
   */
  run(graph: RuntimeGraph): Promise<RunResult> {
    return this.runGraph(graph);
  }

  /**
   * Executes a CompiledGraph (non-loop DAG) end to end. The artifact is
   * validated fail-closed first; a malformed artifact, a bounded loop, an
   * invalid or duplicate slot, or an absent producer output yields a failed
   * RunResult, never a thrown error. Capability input is deterministic: an
   * array with exactly `inputTypes.length` slots, initialized positionally
   * from `staticInputs` (staticInputs[i] fills slot i; use null for a slot
   * a predecessor feeds), then overwritten by producer outputs on slotted
   * edges: the whole producer output when the producer declares no outputs
   * (custom capabilities), or exactly the envelope field selected by the
   * compiled edge (`fromOutput`, or the producer's sole declared output).
   * Named-input nodes receive a null-prototype record keyed by port name.
   * Dependency-only edges enforce order only and inject nothing.
   */
  async runCompiled(compiled: CompiledGraph): Promise<RunResult> {
    let lowered: CompiledRuntimeGraph;
    try {
      lowered = compiledGraphToRuntimeGraph(compiled);
    } catch (err) {
      return {
        status: "failed",
        runId: this.opts.runId ?? "run-compiled-invalid",
        outputs: {},
        evidence: {},
        stepsUsed: 0,
        detail: `invalid compiled artifact: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    // The artifact's own permission set governs authorization: scheduler-
    // wide graphPermissions are ambient authority and are ignored here.
    return this.runGraph(
      lowered.graph,
      (nodeId, outputs, executed) => {
        const node = lowered.nodeById.get(nodeId)!;
        const slots: unknown[] = new Array(node.inputTypes.length);
        // Static inputs are positional: staticInputs[i] is the static value
        // for slot i.
        node.staticInputs.forEach((v, i) => {
          slots[i] = structuredClone(v);
        });
        for (const se of lowered.slotEdges.get(nodeId) ?? []) {
          if (!executed.has(se.producer) || outputs[se.producer] === undefined) {
            throw new Error(
              `absent producer output: '${se.producer}' has no defined output for ` +
                `slot ${se.slot} (failing closed)`,
            );
          }
          const envelope = outputs[se.producer];
          if (types.isProxy(envelope)) {
            throw new Error(
              `producer output for '${se.producer}' is a Proxy; refusing to select ` +
                `an envelope field without executing user code (failing closed)`,
            );
          }
          if (se.fromOutput === undefined) {
            // The producer declares no outputs (custom capability): the whole
            // envelope is passed through, exactly as before.
            slots[se.slot] = envelope;
          } else {
            // Deterministic compiled output selection: exactly the declared
            // envelope field, read off its own descriptor so no getter can
            // execute on the producer's output.
            if (envelope === null || typeof envelope !== "object") {
              throw new Error(
                `producer output for '${se.producer}' is not an object; cannot select ` +
                  `field '${se.fromOutput}' for slot ${se.slot} (failing closed)`,
              );
            }
            const d = Object.getOwnPropertyDescriptor(envelope, se.fromOutput);
            if (d === undefined) {
              throw new Error(
                `absent producer output: '${se.producer}' has no own field '${se.fromOutput}' for ` +
                  `slot ${se.slot} (failing closed)`,
              );
            }
            if (d.get !== undefined || d.set !== undefined) {
              throw new Error(
                `producer output for '${se.producer}' carries an accessor field ` +
                  `'${se.fromOutput}'; refusing to select it (failing closed)`,
              );
            }
            slots[se.slot] = d.value;
          }
        }
        // Explicit slot-to-port mapping from the compiled metadata: a node
        // that declares input ports receives ONE object keyed by port name,
        // which is what named-input capabilities such as money.add and
        // money.subtract consume. The record is null-prototype: compiled port
        // names may be "__proto__", "constructor" or similar, and on a
        // null-prototype record such an assignment is an ordinary own
        // property — never a prototype mutation or an inherited setter.
        // Nodes without ports (custom capabilities) receive the positional
        // array exactly as before.
        if (node.inputPorts !== undefined && node.inputPorts.length > 0) {
          const named: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          node.inputPorts.forEach((port, i) => {
            named[port] = slots[i];
          });
          return named;
        }
        return slots;
      },
      lowered.permissions,
    );
  }

  private async runGraph(
    graph: RuntimeGraph,
    resolveInput?: (
      nodeId: string,
      outputs: Readonly<Record<string, unknown>>,
      executed: ReadonlySet<string>,
    ) => unknown,
    grantedPermissionsOverride?: readonly string[],
  ): Promise<RunResult> {
    const { capabilities, budget, evidence, checkpoints, stop, fallback } = this.opts;
    const policy = this.opts.policy ?? defaultSchedulerPolicy();
    // Validate the graph shape and duplicate ids BEFORE anything else: a
    // malformed graph fails closed as a failed RunResult, it never rejects.
    const shapeError = graphError(graph);
    if (shapeError !== null) {
      return {
        status: "failed",
        runId: this.opts.runId ?? "run-invalid-graph",
        outputs: {},
        evidence: {},
        stepsUsed: 0,
        detail: `invalid graph: ${shapeError}`,
      };
    }
    // Global unit bound: a graph over GLOBAL_LIMIT_BOUNDS.maxUnits is
    // refused before any topology work is done on it.
    if (graph.nodes.length > GLOBAL_LIMIT_BOUNDS.maxUnits) {
      return {
        status: "failed",
        runId: this.opts.runId ?? `run-${graph.id}`,
        outputs: {},
        evidence: {},
        stepsUsed: 0,
        detail:
          `invalid graph: ${graph.nodes.length} nodes exceeds the global bound of ` +
          `${GLOBAL_LIMIT_BOUNDS.maxUnits} units`,
      };
    }
    const runId = this.opts.runId ?? `run-${graph.id}`;
    let order: string[];
    try {
      order = topoOrder(graph.nodes);
    } catch (err) {
      return {
        status: "failed",
        runId,
        outputs: {},
        evidence: {},
        stepsUsed: 0,
        detail: `invalid graph: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    // Null-prototype records: node ids may be "__proto__", "constructor" or
    // "prototype"; on a null-prototype record such a key is an ordinary own
    // property — never a prototype mutation or an inherited setter.
    const outputs: Record<string, unknown> = Object.create(null);
    const boundEvidence: Record<string, unknown[]> = Object.create(null);
    const executed: Set<string> = new Set();
    let steps = 0;
    let nodesRun = 0;
    // Per-run monotonic checkpoint sequence, starting at 1.
    let checkpointSeq = 0;

    // A supplied store must be able to save; fail closed before any node
    // runs rather than discovering it after side effects.
    if (
      checkpoints !== undefined &&
      (checkpoints === null ||
        typeof checkpoints !== "object" ||
        typeof checkpoints.save !== "function")
    ) {
      return {
        status: "failed",
        runId: this.opts.runId ?? `run-${graph.id}`,
        outputs: {},
        evidence: {},
        stepsUsed: 0,
        detail: "invalid checkpoint store: save must be a function",
      };
    }

    /** Builds a checkpoint and awaits the store's save; false on failure. */
    const saveCheckpoint = async (
      nodeId: string,
      state: unknown,
    ): Promise<Checkpoint | undefined> => {
      if (!checkpoints) return undefined;
      checkpointSeq += 1;
      const cp: Checkpoint = {
        runId,
        nodeId,
        seq: checkpointSeq,
        state,
        createdAt: new Date().toISOString(),
      };
      await checkpoints.save(cp);
      return cp;
    };

    const failed = (detail: string): RunResult => ({
      status: "failed",
      runId,
      outputs,
      evidence: boundEvidence,
      stepsUsed: steps,
      detail,
    });

    const exhausted = (detail: string): RunResult => ({
      status: "budget-exhausted",
      runId,
      outputs,
      evidence: boundEvidence,
      stepsUsed: steps,
      detail,
    });

    const stopped = (): RunResult => ({
      status: "stopped",
      runId,
      outputs,
      evidence: boundEvidence,
      stepsUsed: steps,
      detail: stop?.reason() ?? "emergency stop",
    });

    // Validate budgets and every node's retries up-front: a run with
    // out-of-range limits fails closed before any capability is invoked.
    const budgetErrors = [
      budgetError(budget.maxSteps, "maxSteps"),
      ...(budget.maxNodes !== undefined ? [budgetError(budget.maxNodes, "maxNodes")] : []),
    ].filter((e): e is string => e !== null);
    if (budgetErrors.length > 0) return failed(`invalid run budget: ${budgetErrors.join("; ")}`);
    for (const node of graph.nodes) {
      const err = retriesError(node);
      if (err) return failed(err);
    }
    // Graph permission grants, frozen once per run: an op that maps to a
    // permission in the closed TOOL_PERMISSIONS vocabulary is allowed only
    // when that permission is declared. The compiled path passes the
    // artifact's own permission set as the override (and authorizes every
    // unmapped op strictly through the artifact's per-node
    // requiredCapabilities); the raw path falls back to scheduler-wide
    // graphPermissions and gates only model-execution tools, leaving
    // deterministic and custom ops policy-governed as documented.
    const grantedPermissions = new Set(
      grantedPermissionsOverride ?? this.opts.graphPermissions ?? [],
    );
    // The compiled path is active exactly when the artifact's permission
    // set is supplied as the override.
    const compiledPath = grantedPermissionsOverride !== undefined;
    /**
     * The fail-closed permission denial for a node's op, or null when
     * allowed. `explicitGrants` is the node's own requiredCapabilities on
     * the compiled path; it is the ONLY route an unmapped op name has to
     * execution there, so an operation outside the closed vocabulary can
     * never run as an implicitly unpermissioned capability.
     */
    const permissionDenial = (op: string, explicitGrants?: readonly string[]): string | null => {
      const required = requiredPermissionForTool(op);
      if (required !== undefined) {
        // On the raw path only model-execution tools are permission-gated
        // here: the legacy path documents graphPermissions as gating model
        // execution, and leaves non-model ops to the policy layer.
        const gated = compiledPath || isModelTool(op);
        if (gated && !grantedPermissions.has(required)) {
          return (
            `op '${op}' requires graph permission '${required}' not granted by ` +
            "the graph permission set (fail-closed)"
          );
        }
        return null;
      }
      // Model-like unmapped op: fail closed on BOTH paths, before any
      // explicit-grant check. A requiredCapabilities stamp must not
      // authorize an op outside the closed vocabulary.
      if (isModelLikeTool(op)) {
        return (
          `op '${op}' is model-like and is outside the closed tool-permission vocabulary; ` +
          "a requiredCapabilities stamp does not authorize an unmapped model-like op, " +
          "and unsupported model execution fails closed"
        );
      }
      if (compiledPath) {
        // Unmapped op on the compiled path: the closed vocabulary has no
        // permission for it, so it may execute ONLY when the artifact
        // explicitly grants it on the node itself. Anything else is an
        // implicitly unpermissioned capability and fails closed —
        // regardless of how model-like the name is or is not.
        if (explicitGrants !== undefined && explicitGrants.includes(op)) return null;
        return (
          `op '${op}' is outside the closed tool-permission vocabulary and is not ` +
          "explicitly granted by the artifact node (requiredCapabilities); " +
          "it cannot execute as an implicitly unpermissioned capability (fail-closed)"
        );
      }
      // An unmapped model-like op name is unsupported: it is NOT a
      // non-model op, and it must fail closed rather than bypass graph
      // permissions simply because the closed vocabulary does not know it.
      if (isModelLikeTool(op)) {
        return (
          `model-like op '${op}' is not in the closed tool-permission vocabulary; ` +
          "unsupported model execution fails closed"
        );
      }
      return null; // remaining ops are policy-governed (and registry-checked)
    };

    for (const id of order) {
      if (stop?.isStopped()) return stopped();
      if (steps >= budget.maxSteps) return exhausted(`step budget ${budget.maxSteps} reached`);
      if (budget.maxNodes !== undefined && nodesRun >= budget.maxNodes) {
        return exhausted(`node budget ${budget.maxNodes} reached`);
      }

      const node = byId.get(id)!;

      // Authorization first: a denied capability is never invoked and
      // never retried. The per-attempt check below re-authorizes before
      // every attempt so a stateful policy denying a later retry fails
      // closed mid-node.
      if (node.op !== undefined) {
        const denial = permissionDenial(node.op, node.requiredCapabilities);
        if (denial !== null) {
          return failed(denial);
        }
        const decision = policy.decide(node.op);
        if (!decision.allowed) {
          return failed(`capability '${node.op}' denied by policy: ${decision.reason}`);
        }
      }

      // Evidence is bound BEFORE the capability is dispatched. Declared
      // evidence without a binder, or a binding failure, fails closed:
      // zero capability calls for the node and no retries.
      if (node.evidence && node.evidence.length > 0) {
        if (!evidence) {
          return failed(
            `node '${id}' declares evidence [${node.evidence.join(", ")}] ` +
              "but no evidence binder is configured; failing closed",
          );
        }
        try {
          boundEvidence[id] = node.evidence.map((eid) => {
            const bound = evidence.bind(eid, id);
            if (bound === null || bound === undefined) {
              throw new Error(`evidence '${eid}' resolved to a nullish binding; refusing`);
            }
            return bound;
          });
        } catch (err) {
          delete boundEvidence[id];
          return failed(
            `evidence binding failed for node '${id}': ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const tries = (node.retries ?? 0) + 1;
      let lastError: string | undefined;

      // Compiled-path input resolution happens once, before any attempt: a
      // resolver failure (absent producer output) fails closed with zero
      // capability calls.
      let resolvedInput: unknown = node.input;
      if (resolveInput !== undefined && node.op !== undefined) {
        try {
          resolvedInput = resolveInput(id, outputs, executed);
        } catch (err) {
          return failed(
            `input resolution failed for node '${id}': ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      for (let attempt = 1; attempt <= tries; attempt += 1) {
        if (stop?.isStopped()) return stopped();
        if (steps >= budget.maxSteps) return exhausted(`step budget ${budget.maxSteps} reached`);
        // Re-authorize immediately before every execution attempt. A
        // stateful policy that denies a retry fails closed here: the
        // capability is not invoked and no further attempts are made.
        if (node.op !== undefined) {
          const retryDenial = permissionDenial(node.op, node.requiredCapabilities);
          if (retryDenial !== null) {
            return failed(`${retryDenial} (attempt ${attempt})`);
          }
          const retryDecision = policy.decide(node.op);
          if (!retryDecision.allowed) {
            return failed(
              `capability '${node.op}' denied by policy on attempt ${attempt}: ${retryDecision.reason}`,
            );
          }
        }
        steps += 1;
        try {
          if (node.op !== undefined) {
            const cap = capabilities.get(node.op); // throws if absent -> fail closed
            const result = cap.run(resolvedInput);
            // The validated inert snapshot is what is stored, checkpointed
            // and handed downstream: the capability's original value never
            // reaches a structuredClone, so no accessor or Proxy trap can
            // execute there.
            outputs[id] = snapshotInertOutput(id, result);
          } else {
            outputs[id] = node.input;
          }
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }

      nodesRun += 1;

      if (lastError !== undefined) {
        delete boundEvidence[id];
        if (fallback) {
          // The fallback requires BOTH the explicit `ordinaryFallback`
          // feature flag AND policy authorization. Default flags keep it
          // disabled: policy alone can never enable it.
          if (!this.fallbackAllowedByFlags) {
            return failed(
              `${lastError}; ordinary-IJ fallback requires the 'ordinaryFallback' ` +
                "feature flag, which is disabled (fail-closed)",
            );
          }
          const fbDecision = policy.decide(FALLBACK_CAPABILITY);
          if (!fbDecision.allowed) {
            return failed(
              `${lastError}; ordinary-IJ fallback denied by policy: ${fbDecision.reason}`,
            );
          }
          const fallbackResult = fallback.fallback(graph, lastError);
          // The fallback's checkpoint is built here and awaited before the
          // result is returned; a save failure fails the run with a clear
          // checkpoint detail (the fallback already ran, so its result is
          // reported in the detail rather than silently discarded).
          let checkpoint: Checkpoint | undefined;
          try {
            checkpoint = await saveCheckpoint(id, {
              outputs: structuredClone({ ...outputs }),
              failedNode: id,
            });
          } catch (err) {
            return failed(
              `${lastError}; checkpoint save failed for node '${id}': ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
          }
          return {
            status: "fell-back",
            runId,
            outputs,
            evidence: boundEvidence,
            stepsUsed: steps,
            detail: lastError,
            fallbackResult,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
          };
        }
        return failed(lastError);
      }

      // Checkpoint after every completed node; a save failure fails the
      // run with a clear detail and no unhandled promise.
      executed.add(id);
      try {
        await saveCheckpoint(id, { outputs: { [id]: structuredClone(outputs[id]) } });
      } catch (err) {
        return failed(
          `checkpoint save failed for node '${id}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { status: "completed", runId, outputs, evidence: boundEvidence, stepsUsed: steps };
  }
}
