/**
 * Execution limits. The runtime refuses to start a graph whose declared
 * limits exceed the global bounds; the compiler enforces the same rule.
 */

export const GLOBAL_LIMIT_BOUNDS = Object.freeze({
  /** Maximum iterations for any single bounded loop. */
  maxLoopIterations: 1_000,
  /** Maximum units in one compiled graph. */
  maxUnits: 10_000,
  /** Maximum edges (dependency pairs) in one graph. */
  maxEdges: 50_000,
  /** Maximum evidence bindings per unit. */
  maxEvidencePerUnit: 100,
  /** Maximum retries per unit in the scheduler. */
  maxRetriesPerUnit: 5,
  /** Maximum wall-clock budget in milliseconds for one run. */
  maxRunTimeMs: 600_000,
  /** Maximum monetary budget per run (decimal string, USD-scale). */
  maxRunMoney: "100000.00",
} as const);

export interface ExecutionLimits {
  readonly maxLoopIterations: number;
  readonly maxUnits: number;
  readonly maxRetriesPerUnit: number;
  readonly maxRunTimeMs: number;
  /** Optional monetary cap for the run; decimal money string. */
  readonly maxRunMoney?: string;
}

export type LimitName = keyof typeof GLOBAL_LIMIT_BOUNDS;

export function validateLimitsWithinBounds(limits: ExecutionLimits): string[] {
  const errors: string[] = [];
  if (limits.maxLoopIterations > GLOBAL_LIMIT_BOUNDS.maxLoopIterations) {
    errors.push(
      `maxLoopIterations ${limits.maxLoopIterations} exceeds bound ${GLOBAL_LIMIT_BOUNDS.maxLoopIterations}`,
    );
  }
  if (limits.maxUnits > GLOBAL_LIMIT_BOUNDS.maxUnits) {
    errors.push(`maxUnits ${limits.maxUnits} exceeds bound ${GLOBAL_LIMIT_BOUNDS.maxUnits}`);
  }
  if (limits.maxRetriesPerUnit > GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit) {
    errors.push(
      `maxRetriesPerUnit ${limits.maxRetriesPerUnit} exceeds bound ${GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit}`,
    );
  }
  if (limits.maxRunTimeMs > GLOBAL_LIMIT_BOUNDS.maxRunTimeMs) {
    errors.push(
      `maxRunTimeMs ${limits.maxRunTimeMs} exceeds bound ${GLOBAL_LIMIT_BOUNDS.maxRunTimeMs}`,
    );
  }
  return errors;
}
