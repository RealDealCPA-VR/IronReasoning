/**
 * Evaluation harness: arms, metrics, and deterministic case execution.
 * Metrics are computed from run outputs; there are no arbitrary eval
 * predicates -- a metric is one of the enumerated kinds, bound to an
 * explicit field.
 */

import { normalizeDecimal } from "../verify/index.js";

export type MetricKind = "exact-match" | "decimal-invariant" | "contains" | "numeric-delta";

export interface Metric {
  readonly kind: MetricKind;
  /** Dot path into the run output the metric reads. */
  readonly field: string;
  /** Expected value for exact-match/contains; the reference number for numeric-delta. */
  readonly expected?: string;
  /** Maximum absolute delta for numeric-delta. */
  readonly tolerance?: string;
}

export type ArmKind = "baseline" | "candidate" | "ablation";

export interface Arm {
  readonly id: string;
  readonly kind: ArmKind;
  readonly label: string;
}

export interface EvalCase {
  readonly id: string;
  /** The reasoning graph to execute for the case, by library id. */
  readonly graphId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly arms: readonly Arm[];
  readonly metrics: readonly Metric[];
  /** Human notes; never machine-consumed. */
  readonly notes?: string;
}

export interface MetricResult {
  readonly metric: Metric;
  readonly actual: string;
  readonly passed: boolean;
}

export interface EvalCaseResult {
  readonly caseId: string;
  readonly armId: string;
  readonly passed: boolean;
  readonly metricResults: readonly MetricResult[];
}

export interface EvalRunner {
  /**
   * Executes a case for each arm. The runner is provided by the runtime;
   * the harness never imports runtime internals directly, keeping the
   * evaluation surface pure data in and pure results out.
   */
  run(cases: readonly EvalCase[]): Promise<readonly EvalCaseResult[]>;
}

/** Deterministic metric evaluation over an output record. */
export function evaluateMetric(
  metric: Metric,
  output: Readonly<Record<string, unknown>>,
): MetricResult {
  const raw = readPath(output, metric.field);
  const actual = raw === undefined || raw === null ? "" : String(raw);
  let passed = false;
  switch (metric.kind) {
    case "exact-match":
      passed = actual === metric.expected;
      break;
    case "contains":
      passed = metric.expected !== undefined && actual.includes(metric.expected);
      break;
    case "numeric-delta": {
      const a = Number(actual);
      const b = Number(metric.expected);
      const tol = Number(metric.tolerance ?? "0");
      passed = Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
      break;
    }
    case "decimal-invariant": {
      try {
        passed = normalizedDecimal(actual) === normalizedDecimal(metric.expected ?? "");
      } catch {
        passed = false;
      }
      break;
    }
  }
  return { metric, actual, passed };
}

/**
 * Validate and normalize a decimal string for comparison. Accepts any
 * decimal literal (arbitrary scale, explicit sign) and returns the
 * normalized form so equivalent representations ("1.50" vs "1.5",
 * "+0.5" vs "0.50", "-0.00" vs "0") compare equal. Malformed values
 * throw; callers must fail closed rather than compare trimmed strings.
 */
function normalizedDecimal(value: string): string {
  const trimmed = value.trim();
  if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`not a decimal: ${JSON.stringify(value)}`);
  }
  return normalizeDecimal(trimmed);
}

function readPath(obj: Readonly<Record<string, unknown>>, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}
