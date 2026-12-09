/**
 * Optimizer: proposes changes to reasoning artifacts, runs controlled
 * experiments, and promotes winners. Protected definitions -- evaluation
 * cases and anything registered as protected -- are immutable from here.
 * The optimizer can read them and propose candidates, but any attempt to
 * mutate a protected definition is rejected.
 *
 * Promotion never mutates production state: a passing proposal yields a
 * deep-frozen, immutable promotion candidate that an operator must apply
 * out of band, with explicit owner approval recorded on the candidate.
 */

import { createHash } from "node:crypto";
import types from "node:util/types";

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => deepClone(v)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = deepClone(v);
  return out as T;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Anything registered here becomes permanently frozen. */
export class ProtectedStore<T extends { id: string }> {
  private readonly items = new Map<string, Readonly<T>>();

  register(item: T): void {
    if (this.items.has(item.id)) {
      throw new Error(`Protected item '${item.id}' is already registered and cannot be replaced.`);
    }
    // The store keeps a deep clone, deep-frozen: later mutation of the
    // caller's object cannot reach the stored definition, and no nested
    // object inside the stored definition is mutable either.
    this.items.set(item.id, deepFreeze(deepClone(item)) as Readonly<T>);
  }

  get(id: string): Readonly<T> | undefined {
    return this.items.get(id);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Read-only view; callers cannot obtain a mutable reference. */
  list(): readonly Readonly<T>[] {
    return [...this.items.values()];
  }
}

export interface Proposal {
  readonly id: string;
  readonly summary: string;
  /** Change the proposal would apply to a candidate artifact. */
  readonly change: Readonly<Record<string, unknown>>;
  /** The protected evaluation definition ids the proposal must be judged against. */
  readonly evaluationIds: readonly string[];
}

export interface ExperimentResult {
  /** Deterministic id binding this result to its proposal/evaluator/evaluations. */
  readonly experimentId: string;
  readonly proposalId: string;
  readonly evaluationId: string;
  readonly score: number;
  readonly baselineScore: number;
  /** Evaluator that produced this result; results are bound to it. */
  readonly evaluatorId: string;
  readonly evaluatorVersion: string;
}

/** Explicit, auditable owner approval required before any promotion. */
export interface OwnerApproval {
  /** Identity of the owner who approved; must be non-empty. */
  readonly approvedBy: string;
}

/** An immutable, frozen promotion candidate; production is never mutated. */
export interface PromotionCandidate {
  readonly proposalId: string;
  readonly proposal: Proposal;
  readonly results: readonly ExperimentResult[];
  readonly evaluator: Readonly<{ id: string; version: string }>;
  readonly approvedBy: string;
  readonly reason: string;
}

export type PromotionDecision =
  | {
      readonly outcome: "promoted";
      readonly proposalId: string;
      readonly reason: string;
      readonly candidate: PromotionCandidate;
    }
  | { readonly outcome: "rejected"; readonly proposalId: string; readonly reason: string };

export interface OptimizerPolicy {
  /** Minimum relative improvement over baseline to promote. */
  readonly minRelativeImprovement: number;
  /** All evaluations must improve for a promotion to be considered. */
  readonly requireAllEvaluations: boolean;
}

export const defaultOptimizerPolicy: OptimizerPolicy = Object.freeze({
  minRelativeImprovement: 0.05,
  requireAllEvaluations: true,
});

/**
 * Fail-closed validation of the policy: it must be a plain, non-accessor
 * object defining exactly the two known fields, with a finite non-negative
 * numeric threshold and a boolean flag. The returned copy is deep-frozen so
 * later caller mutation cannot alter promotion decisions.
 *
 * Hostile input, including a stateful Proxy, must not be able to smuggle a
 * negative or changed threshold into the snapshot. Following the repository's
 * canonical anti-Proxy pattern (see src/policy/index.ts, src/routing/index.ts):
 * proxies are detected with util.types.isProxy before any other reflective
 * call, so no trap ever executes; every field value is taken exactly once
 * from its own enumerable data descriptor (descriptor.value), and the
 * original object is never indexed or enumerated after (or during)
 * validation. A Proxy that could otherwise disagree with itself across
 * traps/descriptors/direct reads cannot get past the isProxy gate at all.
 */
function validatePolicy(policy: OptimizerPolicy): OptimizerPolicy {
  if (policy === null || typeof policy !== "object") {
    throw new Error("Optimizer policy must be a plain object.");
  }
  // Non-executing internal-slot check; MUST precede Array.isArray,
  // Object.getPrototypeOf, Reflect.ownKeys, getOwnPropertyDescriptor and
  // any other reflective call (those throw on a revoked Proxy otherwise).
  if (types.isProxy(policy)) {
    throw new Error("Optimizer policy must not be a Proxy.");
  }
  if (Array.isArray(policy)) {
    throw new Error("Optimizer policy must be a plain object.");
  }
  const proto = Object.getPrototypeOf(policy);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error("Optimizer policy must be a plain object.");
  }
  const keys = Reflect.ownKeys(policy);
  if (keys.some((k) => typeof k !== "string")) {
    throw new Error("Optimizer policy must not have symbol keys.");
  }
  const sortedKeys = (keys as string[]).slice().sort();
  const expected = ["minRelativeImprovement", "requireAllEvaluations"].sort();
  if (sortedKeys.length !== expected.length || sortedKeys.some((k, i) => k !== expected[i])) {
    throw new Error(
      "Optimizer policy must define exactly 'minRelativeImprovement' and 'requireAllEvaluations'.",
    );
  }
  // Canonical single-read snapshot: values are captured from validated own
  // data descriptors and all checks run against the captured values, so
  // validation and the stored snapshot can never disagree.
  const values: Record<string, unknown> = {};
  for (const key of expected) {
    const descriptor = Object.getOwnPropertyDescriptor(policy, key);
    if (!descriptor || descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new Error(
        `Optimizer policy field '${key}' must be a plain data property, not an accessor.`,
      );
    }
    if (!descriptor.enumerable) {
      throw new Error(`Optimizer policy field '${key}' must be an own enumerable property.`);
    }
    values[key] = descriptor.value;
  }
  if (typeof values["minRelativeImprovement"] !== "number") {
    throw new Error("Optimizer policy 'minRelativeImprovement' must be a number.");
  }
  if (
    !Number.isFinite(values["minRelativeImprovement"] as number) ||
    (values["minRelativeImprovement"] as number) < 0
  ) {
    throw new Error(
      "Optimizer policy 'minRelativeImprovement' must be a finite, non-negative number.",
    );
  }
  if (typeof values["requireAllEvaluations"] !== "boolean") {
    throw new Error("Optimizer policy 'requireAllEvaluations' must be a boolean.");
  }
  return deepFreeze({
    minRelativeImprovement: values["minRelativeImprovement"] as number,
    requireAllEvaluations: values["requireAllEvaluations"] as boolean,
  }) as OptimizerPolicy;
}

/** Deterministic experiment id: bound to proposal, evaluator and evaluations. */
function experimentIdFor(
  proposalId: string,
  evaluatorId: string,
  evaluatorVersion: string,
  evaluationIds: readonly string[],
): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([proposalId, evaluatorId, evaluatorVersion, [...evaluationIds]]))
    .digest("hex");
  return `exp-${hex.slice(0, 16)}`;
}

export interface Evaluator {
  readonly name: string;
  /** Version of the evaluator; results record the version that scored them. */
  readonly version: string;
  /** Deterministic scoring function bound to a protected evaluation definition. */
  score(input: {
    readonly proposal: Proposal;
    readonly definition: Readonly<Record<string, unknown>>;
  }): number;
}

export class Optimizer {
  private readonly proposals: Proposal[] = [];
  /** Internally recorded experiment results, keyed by proposal id. */
  private readonly recorded = new Map<string, readonly ExperimentResult[]>();
  private readonly protectedEvaluations: ProtectedStore<Record<string, unknown> & { id: string }>;
  private readonly evaluator: Evaluator;
  /** Deep-frozen defensive snapshot; caller mutation cannot reach it. */
  private readonly policy: OptimizerPolicy;

  constructor(
    protectedEvaluations: ProtectedStore<Record<string, unknown> & { id: string }>,
    evaluator: Evaluator,
    policy: OptimizerPolicy = defaultOptimizerPolicy,
  ) {
    this.protectedEvaluations = protectedEvaluations;
    this.evaluator = evaluator;
    // Fail closed on hostile policy shapes and snapshot a frozen copy.
    this.policy = validatePolicy(policy);
  }

  submit(proposal: Proposal): void {
    if (this.proposals.some((p) => p.id === proposal.id)) {
      throw new Error(
        `Proposal '${proposal.id}' has already been submitted; duplicate proposal ids are refused.`,
      );
    }
    const seenEvaluations = new Set<string>();
    for (const evaluationId of proposal.evaluationIds) {
      if (seenEvaluations.has(evaluationId)) {
        throw new Error(
          `Proposal '${proposal.id}' requires evaluation '${evaluationId}' more than once; duplicate required evaluation ids are refused.`,
        );
      }
      seenEvaluations.add(evaluationId);
      if (!this.protectedEvaluations.has(evaluationId)) {
        throw new Error(
          `Proposal '${proposal.id}' references unknown or unprotected evaluation '${evaluationId}'; refusing.`,
        );
      }
    }
    // The optimizer keeps a deep-frozen snapshot of the proposal: later
    // caller mutation cannot reach the stored proposal.
    this.proposals.push(deepFreeze(deepClone(proposal)) as Proposal);
  }

  runExperiment(proposalId: string): readonly ExperimentResult[] {
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new Error(`Unknown proposal '${proposalId}'.`);
    const experimentId = experimentIdFor(
      proposalId,
      this.evaluator.name,
      this.evaluator.version,
      proposal.evaluationIds,
    );

    const results: ExperimentResult[] = [];
    for (const evaluationId of proposal.evaluationIds) {
      // The optimizer only ever sees the frozen snapshot; the protected
      // definition cannot be mutated through this path.
      const definition = this.protectedEvaluations.get(evaluationId);
      if (!definition) throw new Error(`Evaluation '${evaluationId}' disappeared; failing closed.`);
      const score = this.evaluator.score({ proposal, definition });
      if (!Number.isFinite(score)) {
        throw new Error(
          `Evaluator '${this.evaluator.name}' returned a non-finite score for evaluation '${evaluationId}'; refusing.`,
        );
      }
      const baselineScore = this.evaluator.score({
        proposal: { ...proposal, change: {} },
        definition,
      });
      if (!Number.isFinite(baselineScore)) {
        throw new Error(
          `Evaluator '${this.evaluator.name}' returned a non-finite baseline score for evaluation '${evaluationId}'; refusing.`,
        );
      }
      results.push({
        experimentId,
        proposalId,
        evaluationId,
        score,
        baselineScore,
        evaluatorId: this.evaluator.name,
        evaluatorVersion: this.evaluator.version,
      });
    }
    // Record the immutable results internally; promotion can only verify
    // against these, never against caller-fabricated numbers.
    const recordedResults = deepFreeze(
      results.map((r) => deepFreeze(deepClone(r))),
    ) as readonly ExperimentResult[];
    this.recorded.set(proposalId, recordedResults);
    return recordedResults;
  }

  promote(
    proposalId: string,
    results: readonly ExperimentResult[],
    approval: OwnerApproval,
  ): PromotionDecision {
    const reject = (reason: string): PromotionDecision => ({
      outcome: "rejected",
      proposalId,
      reason,
    });
    if (results.length === 0) {
      return reject("No experiment results supplied.");
    }
    if (typeof approval?.approvedBy !== "string" || approval.approvedBy.length === 0) {
      return reject("Explicit owner approval is required before any promotion.");
    }
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) return reject(`Unknown proposal '${proposalId}'.`);
    const recordedResults = this.recorded.get(proposalId);
    if (!recordedResults) {
      return reject(
        `No internally recorded experiment results for proposal '${proposalId}'; ` +
          "run an experiment before promoting.",
      );
    }
    // Every supplied result must match an internally recorded result exactly.
    // Forged caller-created results are refused.
    if (results.length !== recordedResults.length) {
      return reject(
        `Supplied result count (${results.length}) does not match the recorded ` +
          `experiment for proposal '${proposalId}' (${recordedResults.length}); refusing.`,
      );
    }
    const recordedByEvaluation = new Map(recordedResults.map((r) => [r.evaluationId, r]));
    for (const supplied of results) {
      const recorded = recordedByEvaluation.get(supplied.evaluationId);
      if (!recorded) {
        return reject(
          `Result for evaluation '${supplied.evaluationId}' has no internally recorded ` +
            `experiment result for proposal '${proposalId}'; refusing forged results.`,
        );
      }
      const fields: Array<keyof ExperimentResult> = [
        "experimentId",
        "proposalId",
        "evaluationId",
        "score",
        "baselineScore",
        "evaluatorId",
        "evaluatorVersion",
      ];
      const mismatched = fields.find((f) => !Object.is(supplied[f], recorded[f]));
      if (mismatched) {
        return reject(
          `Supplied result for evaluation '${supplied.evaluationId}' does not match the ` +
            `internally recorded experiment (field '${String(mismatched)}'); refusing forged results.`,
        );
      }
    }
    // Promotion is judged against the internally recorded results only.
    results = recordedResults;
    const malformed = results.find(
      (r) =>
        r.proposalId !== proposalId ||
        r.evaluatorId !== this.evaluator.name ||
        r.evaluatorVersion !== this.evaluator.version ||
        !Number.isFinite(r.score) ||
        !Number.isFinite(r.baselineScore),
    );
    if (malformed) {
      return reject(
        `Result set does not match proposal '${proposalId}' and evaluator ` +
          `'${this.evaluator.name}@${this.evaluator.version}'; refusing.`,
      );
    }
    const claimed = new Set(results.map((r) => r.evaluationId));
    const missing = proposal.evaluationIds.filter((id) => !claimed.has(id));
    if (missing.length > 0 || results.length !== proposal.evaluationIds.length) {
      return reject(
        `Result set is incomplete or mismatched for proposal '${proposalId}'; missing: [${missing.join(", ")}].`,
      );
    }
    const failed = results.filter((r) => r.score <= r.baselineScore);
    if (this.policy.requireAllEvaluations && failed.length > 0) {
      return reject(`Evaluation '${failed[0]!.evaluationId}' did not improve over baseline.`);
    }
    // Every required evaluation must meet the minimum relative improvement;
    // a single strong evaluation cannot carry weak ones through.
    const relativeImprovement = (r: ExperimentResult): number => {
      if (r.baselineScore === 0) return r.score > 0 ? Number.POSITIVE_INFINITY : 0;
      return (r.score - r.baselineScore) / r.baselineScore;
    };
    for (const result of results) {
      const improvement = relativeImprovement(result);
      if (improvement < this.policy.minRelativeImprovement) {
        return reject(
          `Evaluation '${result.evaluationId}' relative improvement ${improvement.toFixed(4)} is below the required ${this.policy.minRelativeImprovement}.`,
        );
      }
    }
    const best = results.reduce((a, b) => (b.score > a.score ? b : a));
    const bestImprovement = relativeImprovement(best);
    const reason = `All ${results.length} required evaluations meet the policy threshold; best relative improvement ${bestImprovement.toFixed(4)}.`;
    // The candidate is deep-frozen and returned; nothing here mutates
    // production state.
    const candidate = deepFreeze({
      proposalId,
      proposal: deepFreeze(deepClone(proposal)),
      results: deepFreeze(results.map((r) => deepFreeze(deepClone(r)))),
      evaluator: deepFreeze({ id: this.evaluator.name, version: this.evaluator.version }),
      approvedBy: approval.approvedBy,
      reason,
    }) as PromotionCandidate;
    return { outcome: "promoted", proposalId, reason, candidate };
  }
}
