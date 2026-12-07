/**
 * Policy: capability-level rules enforced at execution boundaries.
 * The default policy is fail-closed: when no explicit rule matches, the
 * action is denied. There is no allow-by-default path anywhere.
 */

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

/** Highest valid JS array index: 2**32 - 2. The next integer is a sentinel, not an index. */
const MAX_ARRAY_INDEX = 2 ** 32 - 2;

export interface PolicyRule {
  readonly id: string;
  /**
   * Capability name the rule applies to. Exact name, "*" for all
   * capabilities, or a prefix wildcard like "money.*" for every
   * capability under that prefix.
   */
  readonly capability: string;
  readonly effect: "allow" | "deny";
  /** Human-readable explanation surfaced in the decision. */
  readonly description?: string;
}

export interface Policy {
  readonly name: string;
  /** First matching rule wins; no match fails closed. */
  decide(capability: string): PolicyDecision;
}

/**
 * Validate a single rule descriptor-safely and return a frozen copy.
 *
 * The rule must be a plain object (or null-prototype object), not a proxy,
 * array, or class instance. Every own key must be a string, enumerable, and
 * a data property: accessor properties (get/set), hidden non-enumerable
 * properties and symbol keys are rejected. No getter or proxy trap is ever
 * invoked: proxies are detected with util.types.isProxy before any other
 * operation, and descriptors are read with getOwnPropertyDescriptor, which
 * does not run getters.
 *
 * Every field value is taken from an already-validated own data
 * descriptor: the original rule object is never indexed or destructured
 * after (or during) validation.
 */
function validatedRule(rule: unknown): PolicyRule {
  if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
    throw new TypeError("policy rules must be plain objects");
  }
  if (types.isProxy(rule)) {
    throw new TypeError("policy rules must not be proxies");
  }
  const proto = Object.getPrototypeOf(rule);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("policy rules must be plain objects");
  }
  const keys = new Set<string>();
  const values: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(rule)) {
    if (typeof key !== "string") {
      throw new TypeError(`policy rules must not have symbol keys (got ${String(key)})`);
    }
    const d = Object.getOwnPropertyDescriptor(rule, key);
    if (!d || !d.enumerable) {
      throw new TypeError(`policy rule field '${key}' must be an own enumerable property`);
    }
    if (d.get !== undefined || d.set !== undefined) {
      throw new TypeError(`policy rule field '${key}' must not be an accessor`);
    }
    keys.add(key);
    values[key] = d.value;
  }
  for (const required of ["id", "capability", "effect"] as const) {
    if (!keys.has(required)) {
      throw new TypeError(`policy rule is missing '${required}'`);
    }
    keys.delete(required);
  }
  keys.delete("description");
  if (keys.size > 0) {
    throw new TypeError(`policy rule has unknown field(s): ${[...keys].sort().join(", ")}`);
  }
  const { id, capability, effect, description } = values;
  if (typeof id !== "string" || id.length === 0) {
    throw new TypeError("policy rule 'id' must be a non-empty string");
  }
  if (typeof capability !== "string" || capability.length === 0) {
    throw new TypeError("policy rule 'capability' must be a non-empty string");
  }
  if (effect !== "allow" && effect !== "deny") {
    throw new TypeError("policy rule 'effect' must be 'allow' or 'deny'");
  }
  if (description !== undefined && typeof description !== "string") {
    throw new TypeError("policy rule 'description' must be a string when present");
  }
  return Object.freeze(
    description === undefined
      ? { id, capability, effect }
      : { id, capability, effect, description },
  );
}

export class FailClosedPolicy implements Policy {
  readonly name: string;
  private readonly rules: readonly PolicyRule[];

  constructor(rules: readonly PolicyRule[] = [], name = "fail-closed-policy") {
    if (rules === null || typeof rules !== "object") {
      throw new TypeError("policy rules must be an array");
    }
    if (types.isProxy(rules)) {
      throw new TypeError("policy rules must not be a proxy");
    }
    if (!Array.isArray(rules)) {
      throw new TypeError("policy rules must be an array");
    }
    const proto = Object.getPrototypeOf(rules);
    if (proto !== Array.prototype) {
      throw new TypeError("policy rules must be a plain array");
    }
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("policy name must be a non-empty string");
    }
    // Descriptor-validate the outer array before any map or indexed
    // access: no holes, accessor or non-enumerable elements, symbol keys
    // or extra non-index properties, and the internal list is built from
    // descriptor values, never from `rules[i]`. The policy never again
    // reads the caller's array or rule objects, so later mutation of them
    // cannot change authorization.
    const length = rules.length;
    const indices = new Set<string>();
    for (const key of Reflect.ownKeys(rules)) {
      if (typeof key === "symbol") {
        throw new TypeError("policy rules array must not have symbol keys");
      }
      if (key === "length") continue;
      // Only canonical JS array-index syntax is accepted: "0" or a nonzero
      // decimal without leading zeros. "00" and "01" are not array indices,
      // and nothing at or beyond the array length — including the sentinel
      // 4294967295 (2**32-1) — may carry a rule.
      if (!/^(0|[1-9][0-9]*)$/.test(key)) {
        throw new TypeError(`policy rules array must not have extra properties (got '${key}')`);
      }
      if (Number(key) >= length || Number(key) > MAX_ARRAY_INDEX) {
        throw new TypeError(`policy rules array index '${key}' is out of range (length ${length})`);
      }
      const d = Object.getOwnPropertyDescriptor(rules, key);
      if (!d || !d.enumerable) {
        throw new TypeError(`policy rule at index ${key} must be an own enumerable element`);
      }
      if (d.get !== undefined || d.set !== undefined) {
        throw new TypeError(`policy rule at index ${key} must not be an accessor`);
      }
      indices.add(key);
    }
    const validated: PolicyRule[] = [];
    for (let i = 0; i < length; i += 1) {
      const key = String(i);
      if (!indices.has(key)) {
        throw new TypeError(`policy rules array must not be sparse (missing index ${i})`);
      }
      const value = (Object.getOwnPropertyDescriptor(rules, key) as PropertyDescriptor).value;
      validated.push(validatedRule(value));
    }
    this.rules = Object.freeze(validated);
    this.name = name;
  }

  decide(capability: string): PolicyDecision {
    const match = this.rules.find((r) => ruleMatches(r, capability));
    if (!match) {
      return {
        allowed: false,
        reason: `No policy rule matches capability '${capability}'; default deny (fail-closed).`,
      };
    }
    return {
      allowed: match.effect === "allow",
      reason: match.description ?? `Rule '${match.id}' matched with effect '${match.effect}'.`,
    };
  }
}

/** A rule matches an exact name, the "*" catch-all, or a "prefix.*" glob. */
function ruleMatches(rule: PolicyRule, capability: string): boolean {
  if (rule.capability === "*") return true;
  if (rule.capability === capability) return true;
  if (rule.capability.endsWith(".*")) {
    return capability.startsWith(rule.capability.slice(0, -1));
  }
  return false;
}

/** A policy that denies everything; useful as the boot-time default. */
export function denyAllPolicy(): Policy {
  return new FailClosedPolicy([], "deny-all");
}
import { types } from "node:util";
