/**
 * Reasoning units: the smallest addressable pieces of Iron Reasoning
 * content. RUNTIME shape: do not confuse with the PERSISTED shape of
 * schemas/reasoning-unit.schema.json (see persisted.ts). The persisted unit
 * describes an executable component class (deterministic, model-call,
 * bounded-loop, aggregate) with typed ports; this runtime unit carries
 * epistemic content (assertion, derivation, observation, ...). The kinds do
 * not map onto each other; use persist-adapter.ts for the narrow conversions
 * that exist.
 */

import type { Money } from "./money.js";

export type ReasoningUnitKind =
  | "assertion"
  | "derivation"
  | "observation"
  | "decision"
  | "question"
  | "constraint"
  | "bounded-loop";

export interface ReasoningUnitBase {
  readonly id: string;
  readonly kind: ReasoningUnitKind;
  /** Version of the unit content itself; bumped on meaningful edits. */
  readonly version: number;
  readonly title: string;
  /** The reasoning content. Free text; never executed. */
  readonly body: string;
  /** IDs of units this unit depends on. */
  readonly dependsOn: readonly string[];
  /** IDs of evidence references cited by this unit. */
  readonly evidenceRefs: readonly string[];
  /** Optional capability the unit requires at run time. */
  readonly requiresCapability?: string;
}

/** A bounded loop is the only construct allowed to iterate over a graph. */
export interface BoundedLoopUnit extends ReasoningUnitBase {
  readonly kind: "bounded-loop";
  readonly loop: {
    /** Maximum iterations; the compiler rejects anything above the global bound. */
    readonly maxIterations: number;
    /** ID of the unit applied to each iteration. */
    readonly bodyUnitId: string;
    /** ID of the unit that decides whether to continue. */
    readonly exitConditionUnitId: string;
  };
}

export type ReasoningUnit = ReasoningUnitBase | BoundedLoopUnit;

export function isBoundedLoop(unit: ReasoningUnit): unit is BoundedLoopUnit {
  return unit.kind === "bounded-loop";
}

/** Ledger-observable stage of a unit during a run. */
export type UnitRunStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";

export interface UnitRunOutcome {
  readonly unitId: string;
  readonly status: UnitRunStatus;
  readonly attempts: number;
  /** Money actually spent by this unit's capability calls, if metered. */
  readonly cost?: Money;
}
