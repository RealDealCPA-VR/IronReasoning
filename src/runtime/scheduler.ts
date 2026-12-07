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
import type { CapabilityRegistry } from "./capabilities.js";
import type { Checkpoint, CheckpointStore } from "./checkpoint.js";

export interface RuntimeNode {
  readonly id: string;
  /** Capability to invoke, if any. */
  readonly op?: string;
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

  async run(graph: RuntimeGraph): Promise<RunResult> {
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
    const outputs: Record<string, unknown> = {};
    const boundEvidence: Record<string, unknown[]> = {};
    let steps = 0;
    let nodesRun = 0;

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

      for (let attempt = 1; attempt <= tries; attempt += 1) {
        if (stop?.isStopped()) return stopped();
        if (steps >= budget.maxSteps) return exhausted(`step budget ${budget.maxSteps} reached`);
        // Re-authorize immediately before every execution attempt. A
        // stateful policy that denies a retry fails closed here: the
        // capability is not invoked and no further attempts are made.
        if (node.op !== undefined) {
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
            outputs[id] = cap.run(node.input);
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
          const checkpoint = checkpoints?.record?.(runId, id, { outputs, failedNode: id });
          return checkpoint === undefined
            ? {
                status: "fell-back",
                runId,
                outputs,
                evidence: boundEvidence,
                stepsUsed: steps,
                detail: lastError,
                fallbackResult,
              }
            : {
                status: "fell-back",
                runId,
                outputs,
                evidence: boundEvidence,
                stepsUsed: steps,
                detail: lastError,
                fallbackResult,
                checkpoint,
              };
        }
        return failed(lastError);
      }

      checkpoints?.record?.(runId, id, { outputs: { [id]: outputs[id] } });
    }

    return { status: "completed", runId, outputs, evidence: boundEvidence, stepsUsed: steps };
  }
}
