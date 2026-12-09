/**
 * Execution limits. The runtime refuses to start a graph whose declared
 * limits are malformed or exceed the global bounds; the compiler enforces
 * the same rule.
 */

import { Decimal } from "decimal.js";
import { assertMoneyString } from "./money.js";
import types from "node:util/types";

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

/** Upper bound for hostile-value descriptions so diagnostics stay bounded. */
const MAX_DESCRIPTION_LENGTH = 200;

function truncate(text: string): string {
  return text.length > MAX_DESCRIPTION_LENGTH
    ? `${text.slice(0, MAX_DESCRIPTION_LENGTH)}...(truncated)`
    : text;
}

/** Maximum own properties listed in one object description. */
const MAX_KEYS_SHOWN = 8;

/**
 * Describe a validation input for diagnostics without ever throwing and
 * without ever executing attacker-controlled code. JSON.stringify is never
 * used on objects (it invokes toJSON and getters); Proxy is detected before
 * any reflective operation that could trap; plain objects are described from
 * own property descriptors only, so accessors, Symbol.toStringTag, toJSON and
 * conversion hooks are never invoked. Descriptions are bounded, so cyclic or
 * huge values cannot hang or blow up the output.
 */
function safeDescribe(value: unknown): string {
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  if (typeof value === "string") return truncate(JSON.stringify(value));
  // Proxy detection comes first: types.isProxy reads the internal slot and
  // runs no trap, while almost anything else (ownKeys, getOwnPropertyDescriptor,
  // Object.prototype.toString via Symbol.toStringTag, String(), spread) can.
  if (types.isProxy(value)) return `${typeof value} (proxy)`;
  if (typeof value === "bigint") return `${truncate(String(value))}n (bigint)`;
  if (typeof value === "symbol") {
    // Symbol.description is a plain string slot; no conversion hook exists.
    return value.description === undefined
      ? "symbol"
      : `symbol ${truncate(JSON.stringify(value.description))}`;
  }
  if (typeof value === "function") {
    // Static function tag: String() is never called on a callable, because
    // it would run Function.prototype.toString or an own Symbol.toPrimitive
    // hook. The name is read only through its own data descriptor, and a
    // hostile or accessor name yields the static "(unnamed)" fallback.
    const name = staticFunctionName(value as (...args: unknown[]) => unknown);
    return name === undefined ? "function (unnamed)" : `function ${truncate(JSON.stringify(name))}`;
  }
  // Non-Proxy object: descriptor-safe, bounded diagnostics. No accessors,
  // no Symbol.toStringTag lookup, no JSON.stringify, no recursion.
  if (Array.isArray(value)) {
    try {
      const lengthDesc = Reflect.getOwnPropertyDescriptor(value, "length");
      if (lengthDesc && "value" in lengthDesc && typeof lengthDesc.value === "number") {
        return `array (length ${lengthDesc.value})`;
      }
    } catch {
      // fall through to the empty description
    }
    return "array (uninspectable)";
  }
  try {
    const parts: string[] = [];
    for (const key of Reflect.ownKeys(value).slice(0, MAX_KEYS_SHOWN)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      const name = typeof key === "symbol" ? `[${String(key)}]` : key;
      if ("value" in descriptor) {
        parts.push(`${name}: ${describeValueType(descriptor.value)}`);
      } else {
        // Accessor descriptors are named but never invoked.
        parts.push(`${name}: (accessor)`);
      }
    }
    if (parts.length === 0) return "object (empty or uninspectable)";
    return truncate(`{ ${parts.join(", ")} }`);
  } catch {
    return "object (uninspectable)";
  }
}

/** Static type tag for a descriptor value; never converts or invokes. */
function describeValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * The function's own `name` ONLY when it is a data descriptor whose value is
 * a string. Accessor, hidden, absent or non-string names return undefined:
 * no hook, no getter, no conversion is ever executed on the callable.
 */
function staticFunctionName(fn: (...args: unknown[]) => unknown): string | undefined {
  try {
    const d = Reflect.getOwnPropertyDescriptor(fn, "name");
    if (d && "value" in d && d.enumerable !== undefined && typeof d.value === "string") {
      return d.value.length > 0 ? d.value : undefined;
    }
  } catch {
    // fall through: descriptor read on a non-proxy cannot throw, but fail
    // closed to the static tag regardless.
  }
  return undefined;
}

/**
 * Exact-decimal constructor for limit comparison. Money is compared as an
 * exact decimal, never as a float, so a declared cap of "100000.01" is
 * distinguishable from the "100000.00" bound.
 */
const LimitDecimal = Decimal.clone({ precision: 1_000_000, rounding: Decimal.ROUND_HALF_UP });

export function validateLimitsWithinBounds(limits: ExecutionLimits): string[] {
  const errors: string[] = [];

  const NUMERIC_FIELDS = [
    ["maxLoopIterations", GLOBAL_LIMIT_BOUNDS.maxLoopIterations],
    ["maxUnits", GLOBAL_LIMIT_BOUNDS.maxUnits],
    ["maxRetriesPerUnit", GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit],
    ["maxRunTimeMs", GLOBAL_LIMIT_BOUNDS.maxRunTimeMs],
  ] as const;

  for (const [field, bound] of NUMERIC_FIELDS) {
    const value: unknown = limits[field];
    const firstError = validatePositiveSafeInteger(field, value, bound);
    if (firstError === undefined) {
      // Malformed values are rejected before any bound comparison, so the
      // numeric coercion of a comparison can never fire on a bad value.
      if ((value as number) > bound) {
        errors.push(`${field} ${value as number} exceeds bound ${bound}`);
      }
    } else {
      errors.push(firstError);
    }
  }

  validateRunMoney(limits.maxRunMoney, errors);
  return errors;
}

/**
 * Validate one numeric limit: it must be a number, finite, a whole
 * number, a safe integer, and strictly positive. Returns the first
 * failing message, or undefined when the value is well-formed (bound
 * comparison is the caller's job).
 */
function validatePositiveSafeInteger(
  field: string,
  value: unknown,
  bound: number,
): string | undefined {
  const describe = safeDescribe(value);
  if (typeof value !== "number") {
    return `${field} must be a number; received ${describe}`;
  }
  if (!Number.isFinite(value)) {
    return `${field} must be a finite number; received ${describe}`;
  }
  if (!Number.isInteger(value)) {
    return `${field} must be a whole number; received ${describe}`;
  }
  if (!Number.isSafeInteger(value)) {
    return `${field} must be a safe integer; received ${describe} (safe range ends at ${Number.MAX_SAFE_INTEGER})`;
  }
  if (value < 0) {
    return `${field} must be a positive integer (at least 1); received ${describe}`;
  }
  if (value === 0) {
    return `${field} must be a positive integer (at least 1); received 0`;
  }
  if (value > bound) {
    return `${field} ${value} exceeds bound ${bound}`;
  }
  return undefined;
}

/**
 * Validate the optional monetary cap: a well-formed decimal money string
 * (exact validation, never float parsing), zero allowed as a deny-spend
 * cap, negative or over-bound refused. Validator errors are caught and
 * accumulated as messages rather than thrown.
 */
function validateRunMoney(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "string") {
    errors.push(`maxRunMoney must be a string; received ${safeDescribe(value)}`);
    return;
  }
  let amount: string;
  try {
    amount = assertMoneyString(value);
  } catch (error) {
    errors.push(
      `maxRunMoney is not a valid money string: ${safeDescribe(value)}; ${(error as Error).message}`,
    );
    return;
  }
  const decimal = new LimitDecimal(amount);
  if (decimal.isNegative()) {
    errors.push(`maxRunMoney ${value} is negative; a run money cap must be zero or positive`);
    return;
  }
  const bound = new LimitDecimal(GLOBAL_LIMIT_BOUNDS.maxRunMoney);
  if (decimal.greaterThan(bound)) {
    errors.push(`maxRunMoney ${value} exceeds bound ${GLOBAL_LIMIT_BOUNDS.maxRunMoney}`);
  }
}
