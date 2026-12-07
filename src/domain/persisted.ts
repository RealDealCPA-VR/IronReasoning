/**
 * Persisted artifact types: the shapes defined by the JSON Schemas under
 * `schemas/`, which are authoritative for anything written to disk.
 *
 * These are NOT the runtime shapes in `reasoning-unit.ts`, `graph.ts` and
 * `evidence.ts`. The two families answer different questions:
 *
 *   - Persisted units describe an executable component class (deterministic,
 *     model-call, bounded-loop, aggregate) with typed ports and limits.
 *   - Runtime units describe epistemic content (assertion, derivation,
 *     observation, ...) carried inside a run.
 *
 * The kinds do not map onto each other, a persisted unit has no `body`, and
 * a persisted graph is nodes-plus-edges while a runtime graph is a unit
 * list. Treat them as distinct: use `persist-adapter.ts` for the narrow,
 * honest conversions that exist, and do not assign one where the other is
 * expected. See docs/architecture.md, "Persisted versus runtime shapes".
 */

// ---------------------------------------------------------------- units

/** Port types allowed by schemas/reasoning-unit.schema.json. */
export type PersistedPortType =
  | "string"
  | "number"
  | "boolean"
  | "money"
  | "object"
  | "array"
  | "evidence";

export interface PersistedPort {
  readonly name: string;
  readonly type: PersistedPortType;
  readonly required?: boolean;
  readonly description?: string;
}

export interface PersistedUnitLimits {
  readonly maxSteps: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
}

export interface PersistedUnitVerification {
  readonly mode: "deterministic" | "global-check" | "none";
  readonly description?: string;
}

/** Shape of schemas/reasoning-unit.schema.json. */
export interface PersistedReasoningUnit {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: "deterministic" | "model-call" | "bounded-loop" | "aggregate";
  readonly inputs: readonly PersistedPort[];
  readonly outputs: readonly PersistedPort[];
  readonly limits: PersistedUnitLimits;
  readonly requiredCapabilities?: readonly string[];
  readonly promptTemplateId?: string;
  readonly verification?: PersistedUnitVerification;
  readonly contentHash?: string;
}

// ---------------------------------------------------------------- graphs

export interface PersistedStaticBinding {
  readonly port: string;
  readonly value: unknown;
}

export interface PersistedEvidenceBinding {
  readonly port: string;
  readonly evidenceId: string;
}

export interface PersistedGraphNode {
  readonly nodeId: string;
  readonly unitId: string;
  readonly unitVersion?: string;
  readonly isBoundedLoop?: boolean;
  readonly maxIterations?: number;
  readonly notes?: string;
  readonly staticBindings?: readonly PersistedStaticBinding[];
  readonly evidenceBindings?: readonly PersistedEvidenceBinding[];
}

export type PersistedEdgeKind = "data" | "evidence" | "control";

export interface PersistedGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly fromPort?: string;
  readonly toPort?: string;
  readonly kind?: PersistedEdgeKind;
}

export interface PersistedGraphLimits {
  readonly maxTotalSteps: number;
  readonly maxTotalTokens: number;
  readonly maxWallClockMs: number;
  readonly maxEvidenceRefs: number;
}

export type PersistedPermission =
  | "local-read"
  | "local-write"
  | "network-local-model"
  | "capability:money"
  | "capability:ledger"
  | "capability:retrieval";

export interface PersistedGraphVerification {
  readonly required: boolean;
  readonly modes?: readonly ("deterministic" | "global-check")[];
}

export interface PersistedGraphLifecycle {
  readonly state: "draft" | "reviewed" | "active" | "deprecated" | "retired";
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** Shape of schemas/graph.schema.json. */
export interface PersistedGraph {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly description?: string;
  readonly units: readonly PersistedGraphNode[];
  readonly edges: readonly PersistedGraphEdge[];
  readonly limits: PersistedGraphLimits;
  readonly permissions?: readonly PersistedPermission[];
  readonly verification?: PersistedGraphVerification;
  readonly lifecycle?: PersistedGraphLifecycle;
  readonly evidence?: readonly PersistedEvidenceReference[];
  readonly contentHash?: string;
}

// ---------------------------------------------------------------- evidence

export type PersistedEvidenceKind =
  | "document"
  | "database-row"
  | "tool-output"
  | "user-input"
  | "transcript"
  | "file"
  | "manual-note";

/** Shape of schemas/evidence-reference.schema.json. */
export interface PersistedEvidenceReference {
  readonly evidenceId: string;
  readonly kind: PersistedEvidenceKind;
  readonly source: string;
  readonly contentHash: string;
  readonly uri?: string;
  readonly retrievedAt?: string;
  readonly trust?: "verified" | "unverified" | "derived";
  readonly notes?: string;
}

// ---------------------------------------------------------------- ledger

export interface PersistedBudgetSnapshot {
  readonly stepsRemaining: number;
  readonly tokensRemaining: number;
  readonly wallClockMsRemaining: number;
}

/** Shape of schemas/ledger-record.schema.json. */
export interface PersistedLedgerRecord {
  readonly seq: number;
  readonly runId: string;
  readonly graphId?: string;
  /** Required, matching schemas/ledger-record.schema.json. */
  readonly nodeId: string;
  readonly type:
    | "run-start"
    | "step-start"
    | "step-end"
    | "evidence-bound"
    | "budget"
    | "stop"
    | "error"
    | "run-end";
  readonly status: "ok" | "failed" | "skipped" | "stopped" | "exhausted";
  readonly recordedAt: string;
  readonly attempt?: number;
  readonly attemptsUsed?: number;
  readonly budgetSnapshot?: PersistedBudgetSnapshot;
  readonly evidenceRefs?: readonly string[];
  readonly outputSummary?: string;
  readonly contentHash?: string;
}

// ---------------------------------------------------------------- eval

export type PersistedEvalOp =
  | "equals"
  | "not-equals"
  | "money-equals"
  | "in-range"
  | "is-nonempty"
  | "is-empty";

export interface PersistedEvalCheck {
  readonly port: string;
  readonly op: PersistedEvalOp;
  readonly value?: unknown;
  readonly min?: number;
  readonly max?: number;
}

/** Shape of schemas/eval-case.schema.json. */
export interface PersistedEvalCase {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly graphId?: string;
  readonly input: {
    readonly ports: Readonly<Record<string, unknown>>;
    readonly evidence?: readonly PersistedEvidenceReference[];
  };
  readonly expected: {
    readonly checks: readonly PersistedEvalCheck[];
  };
}
