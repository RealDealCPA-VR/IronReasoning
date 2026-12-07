/**
 * Verification: checks that a run's reasoning artifacts satisfy their
 * declared evidence and verification contracts.
 *
 * Two kinds of verification are provided:
 * - Deterministic verification: pure, local checks (schema shape, evidence
 *   reference presence, decimal invariants). No model involvement.
 * - Global verification: an aggregate pass over the unit plus a pluggable
 *   slot for model-assisted review that is deliberately an interface only.
 */

/**
 * Structural minimum the verifier needs from a reasoning unit. Kept
 * structural so verification never depends on the concrete domain class.
 */
export interface VerifiableUnit {
  readonly id: string;
  readonly requiresModelReview?: boolean;
}

/** What kind of check a verifier performs. */
export type VerificationKind =
  | "schema-shape"
  | "evidence-presence"
  | "decimal-invariant"
  | "graph-structure"
  | "model-review";

export interface VerificationIssue {
  readonly kind: VerificationKind;
  readonly unitId: string | null;
  readonly message: string;
}

export interface VerificationResult {
  readonly passed: boolean;
  readonly issues: readonly VerificationIssue[];
}

/**
 * A single verifier. `verify` must never throw for ordinary invalid input;
 * it returns issues instead. Fail-closed: an internal error is reported as
 * a failed verification, not swallowed.
 */
export interface Verifier {
  readonly kind: VerificationKind;
  readonly name: string;
  verify(input: VerificationInput): VerificationResult;
}

export interface VerificationInput {
  /** The unit under verification, if verifying at unit scope. */
  readonly unit: VerifiableUnit | null;
  /** Evidence references claimed by the unit, if any. */
  readonly evidenceIds: readonly string[];
  /** Ids of evidence records that actually exist for the run. */
  readonly availableEvidenceIds: readonly string[];
  /** Decimal strings asserted equal by a money invariant, if applicable. */
  readonly decimalAssertion?: readonly [left: string, right: string];
}

/** Evidence must be present and resolvable; missing evidence always fails. */
export function verifyEvidencePresence(input: VerificationInput): VerificationResult {
  const available = new Set(input.availableEvidenceIds);
  const missing = input.evidenceIds.filter((id) => !available.has(id));
  if (missing.length > 0) {
    return {
      passed: false,
      issues: missing.map((id) => ({
        kind: "evidence-presence" as const,
        unitId: input.unit?.id ?? null,
        message: `Evidence reference '${id}' is claimed but not present in the run ledger.`,
      })),
    };
  }
  return { passed: true, issues: [] };
}

/** Exact decimal equality check; strings are compared as decimals, not floats. */
export function verifyDecimalInvariant(
  left: string,
  right: string,
  unitId: string | null,
): VerificationResult {
  try {
    const l = parseDecimal(left);
    const r = parseDecimal(right);
    if (l !== r) {
      return {
        passed: false,
        issues: [
          {
            kind: "decimal-invariant" as const,
            unitId,
            message: `Decimal invariant violated: '${left}' != '${right}'.`,
          },
        ],
      };
    }
    return { passed: true, issues: [] };
  } catch {
    return {
      passed: false,
      issues: [
        {
          kind: "decimal-invariant" as const,
          unitId,
          message: `Decimal invariant could not be evaluated: non-decimal input '${left}' or '${right}'.`,
        },
      ],
    };
  }
}

function parseDecimal(s: string): string {
  const trimmed = s.trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`not a decimal: ${s}`);
  }
  return normalizeDecimal(trimmed);
}

/** Normalize a decimal string so 1.50 and 1.5 compare equal. */
export function normalizeDecimal(s: string): string {
  const [rawIntPart, rawFracPart] = s.split(".");
  let intPart = rawIntPart ?? "";
  let fracPart = rawFracPart ?? "";
  const signChar = intPart.startsWith("-") || intPart.startsWith("+") ? intPart[0] : "";
  if (signChar) intPart = intPart.slice(1);
  intPart = intPart.replace(/^0+(?=\d)/, "") || "0";
  fracPart = fracPart.replace(/0+$/, "");
  const negative = signChar === "-" && (intPart !== "0" || fracPart !== "");
  return `${negative ? "-" : ""}${intPart}${fracPart ? `.${fracPart}` : ""}`;
}

/** Deterministic verification: the pure local checks, bundled. */
export class DeterministicVerifier implements Verifier {
  readonly kind = "graph-structure" as const;
  readonly name = "deterministic-verifier";

  verify(input: VerificationInput): VerificationResult {
    const issues: VerificationIssue[] = [];

    if (input.unit === null) {
      issues.push({
        kind: "schema-shape",
        unitId: null,
        message: "No reasoning unit supplied; nothing to verify.",
      });
      return { passed: false, issues };
    }

    if (typeof input.unit.id !== "string" || input.unit.id.length === 0) {
      issues.push({
        kind: "schema-shape",
        unitId: null,
        message: "Reasoning unit is missing a non-empty id.",
      });
    }

    const evidence = verifyEvidencePresence(input);
    issues.push(...evidence.issues);

    if (input.decimalAssertion) {
      const inv = verifyDecimalInvariant(
        input.decimalAssertion[0],
        input.decimalAssertion[1],
        input.unit.id,
      );
      issues.push(...inv.issues);
    }

    return { passed: issues.length === 0, issues };
  }
}

/**
 * Model-assisted review is an interface only. The scaffold provides no
 * implementation; a run that requires it and has none registered must
 * fail closed (see GlobalVerifier).
 */
export interface ModelReviewer {
  readonly name: string;
  review(input: VerificationInput): Promise<VerificationResult>;
}

/** A verifier whose review is asynchronous (model-assisted reviewers). */
export interface AsyncVerifier {
  readonly kind: VerificationKind;
  readonly name: string;
  verify(input: VerificationInput): Promise<VerificationResult>;
}

/**
 * Independent global review. Always asynchronous: it invokes every
 * registered reviewer and aggregates their verdicts with the
 * deterministic checks. It fails closed when a required review is
 * missing, when a reviewer throws, when a reviewer fails, or when a
 * reviewer returns an unknown verdict shape.
 */
export class GlobalVerifier implements AsyncVerifier {
  readonly kind = "graph-structure" as const;
  readonly name = "global-verifier";

  constructor(private readonly reviewers: readonly ModelReviewer[] = []) {}

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const issues: VerificationIssue[] = [];

    // Deterministic part always runs.
    issues.push(...new DeterministicVerifier().verify(input).issues);

    // Fail closed: if model review is required but none is registered,
    // the global pass cannot be declared complete.
    const requiresReview = input.unit?.requiresModelReview === true;
    if (requiresReview && this.reviewers.length === 0) {
      issues.push({
        kind: "model-review",
        unitId: input.unit?.id ?? null,
        message: "Unit requires model review but no ModelReviewer is registered; failing closed.",
      });
    }

    // Every registered reviewer runs, even when review is not required.
    for (const reviewer of this.reviewers) {
      let result: VerificationResult;
      try {
        result = await reviewer.review(input);
      } catch (err) {
        issues.push({
          kind: "model-review",
          unitId: input.unit?.id ?? null,
          message: `Reviewer '${reviewer.name}' threw an exception; failing closed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        continue;
      }
      if (!result || typeof result !== "object" || typeof result.passed !== "boolean") {
        issues.push({
          kind: "model-review",
          unitId: input.unit?.id ?? null,
          message: `Reviewer '${reviewer.name}' returned an unknown verdict; failing closed.`,
        });
        continue;
      }
      if (!result.passed) {
        issues.push({
          kind: "model-review",
          unitId: input.unit?.id ?? null,
          message: `Reviewer '${reviewer.name}' failed verification.`,
        });
        for (const issue of result.issues ?? []) issues.push(issue);
      }
    }

    return { passed: issues.length === 0, issues };
  }
}
