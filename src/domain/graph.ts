/**
 * Reasoning graphs: versioned, content-addressed collections of reasoning
 * units plus execution metadata. RUNTIME shape: do not confuse with the
 * PERSISTED shape of schemas/graph.schema.json (see persisted.ts). A
 * persisted graph is nodes-plus-edges referencing unit files; a runtime
 * graph is a unit list with evidence bindings. Use
 * persist-adapter.ts to lower a persisted graph onto the compiler.
 */

import type { ReasoningUnit } from "./reasoning-unit.js";
import type { CapabilityName } from "./capability.js";
import type { ExecutionLimits } from "./limits.js";
import type { EvidenceReference } from "./evidence.js";

export interface GraphMetadata {
  readonly name: string;
  readonly description?: string;
  readonly createdAt: string;
  readonly lifecycle: GraphLifecycle;
  readonly tags?: readonly string[];
}

export type GraphLifecycle = "draft" | "review" | "active" | "deprecated" | "retired";

export interface VerificationContract {
  /** Deterministic checks run against unit outputs. */
  readonly requiredChecks: readonly VerificationCheck[];
  /** Optional named global verifier, resolved from the verifier registry. */
  readonly globalVerifier?: string;
}

export interface VerificationCheck {
  readonly id: string;
  /** A deterministic check name; free-form predicates are not allowed. */
  readonly check:
    | "evidence-bound"
    | "money-balances"
    | "no-unbounded-refs"
    | "capability-authorized";
  /** Unit IDs the check applies to; empty means all units. */
  readonly appliesTo?: readonly string[];
}

export interface ReasoningGraph {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly metadata: GraphMetadata;
  readonly units: readonly ReasoningUnit[];
  readonly evidence: readonly EvidenceReference[];
  readonly requiredCapabilities: readonly CapabilityName[];
  readonly limits: ExecutionLimits;
  readonly verification: VerificationContract;
}
