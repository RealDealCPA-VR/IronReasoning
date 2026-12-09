/**
 * Deterministic capability registry.
 *
 * Capabilities are named, versioned operations the runtime may invoke.
 * Registration is explicit and the registry is immutable once sealed:
 * after `seal()` every mutation throws, so a running graph cannot gain
 * capabilities mid-flight.
 */
import { Decimal } from "decimal.js";
import { MAX_MONEY_INTEGER_DIGITS, MONEY_SCALE, isMoneyString } from "../domain/money.js";
import { types } from "node:util";

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

/**
 * Dedicated Decimal constructor for money math. The global precision of
 * 28 is documented, but arithmetic here must be EXACT for any accepted
 * value, so money operations use a much larger precision. Accepted
 * values are additionally bounded (see MAX_CAPABILITY_MONEY_INTEGER_DIGITS
 * and the significant-digit cap) so results stay well inside it.
 */
const ExactDecimal = Decimal.clone({ precision: 1_000_000, rounding: Decimal.ROUND_HALF_UP });

/**
 * Maximum integer digits accepted for a money operand, shared with domain
 * money: 25 keeps a sum or difference (<= 26 integer digits) plus 2
 * fractional digits at exactly 28 significant digits, i.e. compatible with
 * the documented Decimal precision. A 26-integer-digit exact RESULT may be
 * returned, but it can never become a later OPERAND.
 */
export const MAX_CAPABILITY_MONEY_INTEGER_DIGITS = MAX_MONEY_INTEGER_DIGITS;

/** A deterministic capability: same inputs, same outputs, no I/O. */
export interface Capability {
  readonly name: string;
  readonly version: string;
  /** Canonical JSON-serializable input. */
  readonly inputSchemaHint?: string;
  /**
   * Names of the fields this capability's output envelope carries, when the
   * output is a named record. Optional: capabilities with opaque or
   * primitive outputs declare none, and downstream compiled slots then
   * receive the whole output. Compiled graphs use this metadata to select
   * downstream slot values deterministically.
   */
  readonly outputs?: readonly string[];
  run(input: unknown): unknown;
}

/** Money values are decimal strings with at most two fractional digits. */
export type Money = string;

/**
 * Strict semantic version: MAJOR.MINOR.PATCH, numeric, no leading zeros,
 * no prerelease or build metadata. Components are parsed as bigint so
 * comparison never collapses integers above Number.MAX_SAFE_INTEGER
 * (e.g. 9007199254740992 vs 9007199254740993, distinct as bigints but
 * the same unsafe number). Versions are compared numerically component
 * by component, never lexicographically.
 */
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export interface SemanticVersion {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
}

export class InvalidCapabilityVersionError extends Error {
  constructor(version: string) {
    super(
      `capability version must be MAJOR.MINOR.PATCH integers with no leading zeros ` +
        `(got ${JSON.stringify(version)})`,
    );
    this.name = "InvalidCapabilityVersionError";
  }
}

export function parseSemanticVersion(version: string): SemanticVersion {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new InvalidCapabilityVersionError(version);
  }
  // SEMVER_RE guarantees exactly three dot-separated decimal components,
  // so every index below is a present, numeric string; the non-null
  // assertions are justified by the regex validation above.
  const parts = version.split(".");
  return { major: BigInt(parts[0]!), minor: BigInt(parts[1]!), patch: BigInt(parts[2]!) };
}

/** Numeric comparison by major, then minor, then patch. */
export function compareSemanticVersion(a: SemanticVersion, b: SemanticVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

export function assertMoney(value: string, label = "money"): void {
  // Same structural semantics as domain money: decimal digits, optional
  // fractional part of at most MONEY_SCALE digits, no exponent, no
  // separators. More than two fractional digits is rejected outright --
  // runtime money is never silently rounded.
  if (typeof value !== "string" || !isMoneyString(value)) {
    throw new Error(
      `${label} must be a decimal string with at most ${MONEY_SCALE} fractional ` +
        `digits, got ${JSON.stringify(value)}`,
    );
  }
}

/**
 * Refuse money values whose magnitude would make decimal arithmetic
 * inexact. The structural check above already caps fractional digits at
 * two, so the integer-digit bound alone keeps every accepted value inside
 * the documented 28 significant digits. Called before every money operation.
 */
function assertMoneyBounded(value: string, label: string): void {
  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  // isMoneyString guarantees a leading integer part; a fractional part is
  // optional, so index 1 may legitimately be absent.
  const parts = unsigned.split(".");
  const intPart = parts[0]!;
  const intDigits = intPart.replace(/^0+(?=\d)/, "").length;
  if (intDigits > MAX_CAPABILITY_MONEY_INTEGER_DIGITS) {
    throw new Error(
      `${label} has ${intDigits} integer digits; maximum accepted is ` +
        `${MAX_CAPABILITY_MONEY_INTEGER_DIGITS} (exact ${MONEY_SCALE}-decimal arithmetic bound)`,
    );
  }
}

/** Exact addition of two decimal money strings; result is a canonical string. */
export function moneyAdd(a: Money, b: Money): Money {
  assertMoney(a, "a");
  assertMoney(b, "b");
  assertMoneyBounded(a, "a");
  assertMoneyBounded(b, "b");
  return new ExactDecimal(a).plus(new ExactDecimal(b)).toFixed();
}

/** Exact subtraction of two decimal money strings; result is a canonical string. */
export function moneySubtract(a: Money, b: Money): Money {
  assertMoney(a, "a");
  assertMoney(b, "b");
  assertMoneyBounded(a, "a");
  assertMoneyBounded(b, "b");
  return new ExactDecimal(a).minus(new ExactDecimal(b)).toFixed();
}

/**
 * Invariant check: `sum(parts)` must equal `total` exactly.
 * Returns the exact difference on failure so callers can report it.
 */
export function assertMoneyInvariant(parts: readonly Money[], total: Money): void {
  assertMoney(total, "total");
  assertMoneyBounded(total, "total");
  const sum = parts.reduce<Decimal>((acc, p) => {
    assertMoney(p, "part");
    assertMoneyBounded(p, "part");
    return acc.plus(new ExactDecimal(p));
  }, new ExactDecimal(0));
  if (!sum.eq(new ExactDecimal(total))) {
    throw new Error(
      `money invariant violated: parts sum to ${sum.toFixed()} but total is ${total} (diff ${sum.minus(new ExactDecimal(total)).toFixed()})`,
    );
  }
}

/**
 * Registration is descriptor-driven: nothing on a capability is ever read
 * through ordinary property access, so no getter and no Proxy trap can
 * execute while the registry decides whether to accept it. A capability
 * must be a plain (Object.prototype or null-prototype) object whose own
 * properties are exactly the known fields, each an enumerable data (value)
 * descriptor; Proxies, accessors, hidden (non-enumerable) fields, symbol
 * keys and unsupported prototypes are rejected before any field value is
 * read.
 */
const CAPABILITY_FIELDS: readonly string[] = [
  "name",
  "version",
  "run",
  "inputSchemaHint",
  "outputs",
];

function assertNotProxy(value: unknown, label: string): void {
  // Checked before every other reflective operation: each Proxy internal
  // method is a trap a hostile proxy could use to observe or alter the walk.
  if (types.isProxy(value)) {
    throw new Error(`${label} must not be a Proxy`);
  }
}

function readOwnField(cap: object, field: string): { present: boolean; value: unknown } {
  const d = Object.getOwnPropertyDescriptor(cap, field);
  if (d === undefined) return { present: false, value: undefined };
  if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
    throw new Error(`capability.${field} must be a data property; accessors are rejected`);
  }
  if (!d.enumerable) {
    throw new Error(
      `capability.${field} must be an enumerable own property; hidden fields are rejected`,
    );
  }
  return { present: true, value: d.value };
}

/**
 * Descriptor-safe validation and copying of a capability's `outputs` array.
 *
 * The array is proved inert BEFORE any element or property is read: a Proxy
 * is rejected with `types.isProxy` (a non-executing internal-slot check),
 * and only then are own descriptors consulted. No property is ever read
 * through ordinary access, so no getter fires and no Proxy trap can run --
 * the Proxy rejection happens first, so it cannot even be reached.
 *
 * Rejected: Proxy arrays, arrays whose `length` is an accessor or not a
 * non-negative integer, sparse arrays (holes), extra own string properties
 * beyond `length` and canonical element indices, any symbol-keyed own
 * property, accessor elements, and non-string / empty / duplicate
 * elements. Copying reads each element off its own data descriptor into a
 * fresh frozen array; the caller's array is never retained.
 */
function validateAndCopyOutputs(capName: string, value: unknown): readonly string[] {
  assertNotProxy(value, `capability ${capName} outputs`);
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `capability ${capName} outputs must be a non-empty array of unique non-empty strings ` +
        "when present",
    );
  }
  const lenDesc = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lenDesc === undefined ||
    lenDesc.get !== undefined ||
    lenDesc.set !== undefined ||
    !("value" in lenDesc) ||
    typeof lenDesc.value !== "number" ||
    !Number.isInteger(lenDesc.value) ||
    lenDesc.value < 0
  ) {
    throw new Error(`capability ${capName} outputs must have a plain integer length`);
  }
  const len = lenDesc.value;
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`capability ${capName} outputs must not have symbol-keyed properties`);
  }
  // Every own string property must be `length` or a canonical array index
  // below len; anything else (including "0e0", "01" or an index at/above
  // len) is an extra property and is rejected without being read.
  for (const own of Object.getOwnPropertyNames(value)) {
    if (own === "length") continue;
    const idx = Number(own);
    if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== own) {
      throw new Error(`capability ${capName} outputs has unexpected own property "${own}"`);
    }
  }
  const seen = new Set<string>();
  const copy: string[] = [];
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (d === undefined) {
      throw new Error(`capability ${capName} outputs must be dense; element ${i} is a hole`);
    }
    if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
      throw new Error(
        `capability ${capName} outputs element ${i} must be a data property; accessors are rejected`,
      );
    }
    const o = d.value;
    if (typeof o !== "string" || o.length === 0) {
      throw new Error(
        `capability ${capName} outputs must be a non-empty array of unique non-empty strings ` +
          "when present",
      );
    }
    if (seen.has(o)) {
      throw new Error(`capability ${capName} outputs must not contain duplicates (got "${o}")`);
    }
    seen.add(o);
    copy.push(o);
  }
  return Object.freeze(copy);
}

/**
 * The callable `run` may keep its identity, but its own mutable properties
 * must not provide a behavior mutation path. Functions carrying custom own
 * state are rejected outright. Built-in own metadata (`name`, `length`) is
 * accepted; a `prototype` own property is accepted only when it is an
 * inert plain object (Object.prototype or null prototype, no own
 * properties, no symbols): it is deeply frozen so post-registration
 * mutation of its shape or values cannot alter behavior. Arrow functions
 * and built-ins carry no prototype own property (or an undefined-valued
 * one) and are unaffected. Freezing the function itself closes every
 * property-based mutation path on it. The prototype is inspected only
 * through its own descriptors -- nothing is invoked, so no getter or
 * Proxy trap fires during validation. The function's internal prototype
 * is checked as well: `Object.getPrototypeOf(run)` is read exactly once,
 * after the Proxy rejection, and only compared for identity, so a hostile
 * prototype is never inspected through any trapping operation.
 *
 * Closure state is a documented limit: a function's behavior may always
 * depend on closed-over bindings, which are trusted code and cannot
 * generically be snapshotted or frozen -- no descriptor walk sees them.
 * Freezing closes the property path; it cannot close the closure path.
 */
/**
 * A retained `prototype` own property must be inert: a plain object whose
 * only allowed own property is the standard non-enumerable `constructor`
 * self-reference, and no symbols. Freezing it removes every mutation path
 * (adding fields, re-pointing `constructor`), while the ordinary declared
 * function's shape stays intact. Inspected descriptor-by-descriptor only;
 * nothing is invoked.
 */
function assertInertPrototype(proto: object, label: string, fn: object): void {
  assertNotProxy(proto, label);
  const protoOf = Object.getPrototypeOf(proto);
  if (protoOf !== Object.prototype && protoOf !== null) {
    throw new Error(`${label} must be a plain object; custom prototypes are rejected`);
  }
  if (Object.getOwnPropertySymbols(proto).length > 0) {
    throw new Error(`${label} must not have symbol-keyed properties`);
  }
  const names = Object.getOwnPropertyNames(proto);
  const unexpected = names.filter((n) => n !== "constructor");
  if (unexpected.length > 0) {
    throw new Error(
      `${label} must be inert; own state is rejected (found "${unexpected.join('", "')}")`,
    );
  }
  const ctor = Object.getOwnPropertyDescriptor(proto, "constructor");
  if (ctor && (ctor.get !== undefined || ctor.set !== undefined || !("value" in ctor))) {
    throw new Error(`${label}.constructor must be a data property; accessors are rejected`);
  }
  if (ctor && ctor.value !== fn) {
    throw new Error(`${label}.constructor must reference the run function itself`);
  }
  Object.freeze(proto);
}

/**
 * The run function's internal `[[Prototype]]` must be `Function.prototype`
 * or `null`. A custom inherited prototype (installed, for example, with
 * `Object.setPrototypeOf`) is a mutable shared object: properties added or
 * changed on it after registration would silently change the registered
 * behavior, and it cannot be trusted the way the standard built-ins are.
 * Read once, identity-compared, and never walked -- if it is not one of
 * the two allowed values it is rejected outright, so a Proxy prototype is
 * never inspected further (no trap fires).
 */
function assertInternalFunctionPrototype(fn: object, label: string): void {
  const internal = Object.getPrototypeOf(fn);
  if (internal !== Function.prototype && internal !== null) {
    throw new Error(
      `${label} must inherit from Function.prototype or null; ` +
        `custom internal prototypes are rejected`,
    );
  }
}

function assertSafeFunctionOwnState(fn: object, label: string): void {
  for (const own of Object.getOwnPropertyNames(fn)) {
    if (own === "name" || own === "length" || own === "prototype") continue;
    throw new Error(`${label} must not carry custom own state (own property "${own}")`);
  }
  for (const own of ["name", "length", "prototype"] as const) {
    const d = Object.getOwnPropertyDescriptor(fn, own);
    if (d && (d.get !== undefined || d.set !== undefined || !("value" in d))) {
      throw new Error(`${label}.${own} must be a data property; accessors are rejected`);
    }
  }
  const proto = Object.getOwnPropertyDescriptor(fn, "prototype");
  // Arrow functions and built-ins carry no prototype (or an undefined-valued
  // one), which is harmless: no constructable shared state is reachable. A
  // non-object value likewise. Only a real object is validated and frozen.
  if (proto && typeof proto.value === "object" && proto.value !== null) {
    assertInertPrototype(proto.value, `${label}.prototype`, fn);
  }
  // The internal prototype is checked after the Proxy rejection and after
  // the own-prototype walk: reading it is a single non-trapping
  // getPrototypeOf, and a rejected custom prototype is never touched again.
  assertInternalFunctionPrototype(fn, label);
}

const moneyOps: Record<string, Capability> = {
  "money.add": {
    name: "money.add",
    version: "1.0.0",
    inputSchemaHint: '{"a": Money, "b": Money}',
    outputs: ["sum"],
    run(input) {
      const { a, b } = input as { a: Money; b: Money };
      return { sum: moneyAdd(a, b) };
    },
  },
  "money.subtract": {
    name: "money.subtract",
    version: "1.0.0",
    inputSchemaHint: '{"a": Money, "b": Money}',
    outputs: ["difference"],
    run(input) {
      const { a, b } = input as { a: Money; b: Money };
      return { difference: moneySubtract(a, b) };
    },
  },
  "money.invariant": {
    name: "money.invariant",
    version: "1.0.0",
    inputSchemaHint: '{"parts": Money[], "total": Money}',
    outputs: ["ok"],
    run(input) {
      const { parts, total } = input as { parts: Money[]; total: Money };
      assertMoneyInvariant(parts, total);
      return { ok: true };
    },
  },
};

export class CapabilityRegistry {
  private readonly caps = new Map<string, Capability>();
  private sealed = false;

  /**
   * Validates and stores an immutable snapshot of the capability. The
   * registry never holds the caller's object: name, version and run are
   * copied into a frozen record, and the caller's object itself is frozen
   * too, so neither route can later change what the registry executes.
   * `run` stays a callable function on the snapshot -- the same function
   * identity, frozen so its own properties are no longer mutable. All field
   * values are read off own data descriptors; nothing is read through
   * ordinary access, so no getter or Proxy trap ever executes during
   * registration.
   */
  register(cap: Capability): void {
    if (cap === null || typeof cap !== "object") {
      throw new Error("capability must be an object with name, version and run");
    }
    assertNotProxy(cap, "capability");
    const proto = Object.getPrototypeOf(cap);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("capability must be a plain object (Object.prototype or a null prototype)");
    }
    if (Object.getOwnPropertySymbols(cap).length > 0) {
      throw new Error("capability must not have symbol-keyed properties");
    }
    for (const own of Object.getOwnPropertyNames(cap)) {
      if (!CAPABILITY_FIELDS.includes(own)) {
        throw new Error(`capability has unexpected own property "${own}"`);
      }
    }
    const nameField = readOwnField(cap, "name");
    const versionField = readOwnField(cap, "version");
    const runField = readOwnField(cap, "run");
    const hintField = readOwnField(cap, "inputSchemaHint");
    const outputsField = readOwnField(cap, "outputs");
    const name = nameField.value;
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("capability name must be a non-empty string");
    }
    const version = versionField.value;
    if (!versionField.present || typeof version !== "string") {
      throw new Error(`capability ${name} must have a string version`);
    }
    // Versions are validated at registration; malformed versions are
    // rejected rather than silently mis-ordered at lookup time.
    parseSemanticVersion(version);
    if (!runField.present || typeof runField.value !== "function") {
      throw new Error(`capability ${name} must have a callable run function`);
    }
    if (hintField.present && hintField.value !== undefined && typeof hintField.value !== "string") {
      throw new Error(
        `capability ${name} inputSchemaHint must be a string when present ` +
          `(got ${typeof hintField.value})`,
      );
    }
    if (outputsField.present && outputsField.value !== undefined) {
      // Descriptor-safe: proves the array inert (no Proxy, no accessors,
      // no holes, no extra keys) and copies it without ever invoking a
      // getter or Proxy trap. See validateAndCopyOutputs.
      validateAndCopyOutputs(name, outputsField.value);
    }
    if (this.sealed) throw new Error(`registry sealed; cannot register ${name}`);
    const key = `${name}@${version}`;
    if (this.caps.has(key)) throw new Error(`duplicate capability ${key}`);
    assertNotProxy(runField.value, `capability ${name} run`);
    assertSafeFunctionOwnState(runField.value as object, `capability ${name} run`);
    const run = Object.freeze(runField.value as unknown as Capability["run"]);
    // Copied, never retained by reference: the caller could mutate its own
    // array after registration and silently change what downstream compiled
    // slots select. validateAndCopyOutputs builds a fresh frozen array off
    // own data descriptors; the caller's array is never touched again.
    const outputs =
      outputsField.present && outputsField.value !== undefined
        ? validateAndCopyOutputs(name, outputsField.value)
        : undefined;
    const snapshot: Capability = Object.freeze({
      name,
      version,
      ...(hintField.present && hintField.value !== undefined
        ? { inputSchemaHint: hintField.value as string }
        : {}),
      ...(outputs !== undefined ? { outputs } : {}),
      run,
    });
    // Freeze the caller's object as well: any later attempt to reassign
    // name, version or run on it throws instead of changing a registered
    // capability behind the registry's back.
    Object.freeze(cap);
    this.caps.set(key, snapshot);
  }

  /** Latest-version lookup by name. */
  get(name: string): Capability {
    let found: Capability | undefined;
    let foundVersion: SemanticVersion | undefined;
    for (const cap of this.caps.values()) {
      if (cap.name !== name) continue;
      const version = parseSemanticVersion(cap.version);
      if (!found || compareSemanticVersion(version, foundVersion!) > 0) {
        found = cap;
        foundVersion = version;
      }
    }
    if (!found) throw new Error(`capability not found: ${name}`);
    return found;
  }

  has(name: string): boolean {
    try {
      this.get(name);
      return true;
    } catch {
      return false;
    }
  }

  seal(): void {
    this.sealed = true;
  }
}

/** Registry preloaded with the deterministic money operations. */
export function defaultCapabilityRegistry(): CapabilityRegistry {
  const reg = new CapabilityRegistry();
  for (const cap of Object.values(moneyOps)) reg.register(cap);
  reg.seal();
  return reg;
}
