/**
 * Strict canonical JSON: one validator, one serializer and one snapshot
 * builder shared by the registry, ledger, compiler and artifact hashing so
 * every persisted value is held to the same contract.
 *
 * Accepted: null, strings, booleans, finite numbers, dense arrays whose own
 * properties are only enumerable writable VALUE index properties (plus
 * `length`), and plain (Object.prototype) or null-prototype objects whose own
 * properties are only enumerable writable VALUE string properties.
 * With `{ allowFrozen: true }` (the ledger hydrate trust boundary, which must
 * accept snapshots this ledger froze), the writable requirement on own data
 * properties is relaxed; nothing else changes.
 *
 * Rejected, with the offending path: undefined, functions, symbols, bigint,
 * non-finite numbers, accessor (get/set) properties, non-enumerable own data
 * properties, non-writable (frozen) properties, symbol-keyed properties,
 * sparse array holes, non-index own properties on arrays, any non-plain
 * prototype (Date, Map, Set, class instances, ...), Proxy objects — detected
 * recursively with `util.types.isProxy`, a non-trapping standard API — and
 * reference cycles.
 *
 * Serialization is descriptor-driven and fused with validation: every value
 * is read off its own data descriptor, never through ordinary property
 * access, and `toJSON` is never consulted (a function-valued `toJSON` is
 * rejected like any other function; a data-valued one is ordinary content).
 * JSON.stringify is used only on primitive strings, for scalar escaping.
 */

import { types } from "node:util";

/** Raised when a value is not representable in strict canonical JSON. */
export class CanonicalJsonError extends TypeError {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(`canonical JSON violation at ${path}: ${reason}`);
    this.name = "CanonicalJsonError";
    this.path = path;
    this.reason = reason;
  }
}

const CANONICAL_INDEX_RE = /^(0|[1-9][0-9]*)$/;

export function assertCanonicalJson(
  value: unknown,
  path = "$",
  options?: { readonly allowFrozen?: boolean },
): void {
  // Ancestors on the current walk path: a reference back into them is a
  // cycle, which canonical JSON cannot represent at all. A Set (not
  // recursion depth) because an infinite structure would otherwise overflow
  // the stack before producing a useful error.
  const ancestors = new Set<object>();
  visit(value, path, ancestors, options?.allowFrozen === true, null);
}

/**
 * Prototype labels resolved by identity, never by reading a property of the
 * prototype: a hostile prototype could expose `constructor` as a getter.
 */
const KNOWN_PROTOTYPE_LABELS: ReadonlyMap<object, string> = new Map<object, string>([
  [Date.prototype, "Date"],
  [Map.prototype, "Map"],
  [Set.prototype, "Set"],
  [WeakMap.prototype, "WeakMap"],
  [WeakSet.prototype, "WeakSet"],
  [RegExp.prototype, "RegExp"],
  [Error.prototype, "Error"],
  [Promise.prototype, "Promise"],
]);

function isValuePropertyDescriptor(d: PropertyDescriptor): boolean {
  return d.get === undefined && d.set === undefined && "value" in d;
}

/**
 * One fused pass: validates `value` against the canonical contract and, when
 * `out` is an array, appends the key-sorted JSON serialization token by
 * token. Container values are read exclusively from own data descriptors —
 * an accessor is rejected, never invoked — so hostile input cannot execute
 * getters (or `toJSON`) while it is being validated or hashed.
 */
function visit(
  value: unknown,
  path: string,
  ancestors: Set<object>,
  allowFrozen: boolean,
  out: string[] | null,
): void {
  if (value === undefined) {
    throw new CanonicalJsonError(path, "undefined is not canonical JSON");
  }
  if (value === null) {
    out?.push("null");
    return;
  }
  switch (typeof value) {
    case "string":
      // JSON.stringify on a primitive string is scalar escaping only: no
      // toJSON lookup and no property access is possible.
      out?.push(JSON.stringify(value));
      return;
    case "boolean":
      out?.push(value ? "true" : "false");
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(path, `non-finite number ${String(value)}`);
      }
      out?.push(String(value));
      return;
    case "bigint":
    case "symbol":
    case "function":
      throw new CanonicalJsonError(path, `${typeof value} is not canonical JSON`);
    default:
      break;
  }
  // Checked before any reflective operation: every Proxy internal method
  // (getPrototypeOf, ownKeys, getOwnPropertyDescriptor, ...) is a trap a
  // hostile proxy could use to observe or alter the walk.
  if (types.isProxy(value)) {
    throw new CanonicalJsonError(path, "proxy is not canonical JSON");
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    // The label comes from an identity map, never from reading a property
    // (such as `constructor.name`) off the prototype: a hostile prototype
    // could expose that as a getter and this validator must not execute it.
    const label = KNOWN_PROTOTYPE_LABELS.get(proto) ?? "a non-plain-object";
    throw new CanonicalJsonError(path, `${label} prototype is not a plain object or array`);
  }
  const container = value as object;
  if (ancestors.has(container)) {
    throw new CanonicalJsonError(path, "cyclic reference cannot be represented in canonical JSON");
  }
  if (Object.getOwnPropertySymbols(container).length > 0) {
    throw new CanonicalJsonError(path, "symbol-keyed property is not canonical JSON");
  }
  ancestors.add(container);
  try {
    if (Array.isArray(container)) {
      visitArray(container, path, ancestors, allowFrozen, out);
    } else {
      visitObject(container as Record<string, unknown>, path, ancestors, allowFrozen, out);
    }
  } finally {
    ancestors.delete(container);
  }
}

function visitArray(
  arr: readonly unknown[],
  path: string,
  ancestors: Set<object>,
  allowFrozen: boolean,
  out: string[] | null,
): void {
  for (const name of Object.getOwnPropertyNames(arr)) {
    if (name === "length") continue;
    if (!CANONICAL_INDEX_RE.test(name) || Number(name) >= arr.length) {
      throw new CanonicalJsonError(
        path,
        `unsupported own property "${name}" on array is not canonical JSON`,
      );
    }
    const d = Object.getOwnPropertyDescriptor(arr, name)!;
    if (!isValuePropertyDescriptor(d) || !d.enumerable || !(d.writable || allowFrozen)) {
      throw new CanonicalJsonError(
        `${path}[${name}]`,
        "array index is not an enumerable writable value property",
      );
    }
  }
  // Index-based walk, not forEach: forEach skips holes, so a sparse array
  // would silently serialize as if its holes were null.
  out?.push("[");
  for (let i = 0; i < arr.length; i++) {
    // hasOwnProperty, not `in`: `in` consults the prototype chain, so an
    // inherited index property would both mask a sparse hole and let its
    // getter execute. Recursion reads the own data descriptor's value, never
    // an indexed read, so no getter on any prototype (or own accessor,
    // already rejected above) can execute.
    if (!Object.prototype.hasOwnProperty.call(arr, i)) {
      throw new CanonicalJsonError(`${path}[${i}]`, "sparse array hole is not canonical JSON");
    }
    if (i > 0) out?.push(",");
    visit(
      Object.getOwnPropertyDescriptor(arr, i)!.value,
      `${path}[${i}]`,
      ancestors,
      allowFrozen,
      out,
    );
  }
  out?.push("]");
}

function visitObject(
  obj: Record<string, unknown>,
  path: string,
  ancestors: Set<object>,
  allowFrozen: boolean,
  out: string[] | null,
): void {
  const names = Object.getOwnPropertyNames(obj).sort();
  out?.push("{");
  let first = true;
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(obj, name)!;
    if (!isValuePropertyDescriptor(d)) {
      throw new CanonicalJsonError(`${path}.${name}`, "accessor property is not canonical JSON");
    }
    if (!d.enumerable) {
      throw new CanonicalJsonError(
        `${path}.${name}`,
        "non-enumerable own property would be silently dropped by canonical JSON",
      );
    }
    if (!d.writable && !allowFrozen) {
      throw new CanonicalJsonError(
        `${path}.${name}`,
        "non-writable own property is not canonical JSON",
      );
    }
    if (!first) out?.push(",");
    first = false;
    out?.push(`${JSON.stringify(name)}:`);
    visit(d.value, `${path}.${name}`, ancestors, allowFrozen, out);
  }
  out?.push("}");
}

/**
 * Key-sorted canonical JSON of `value`, validated while it is serialized.
 * Because validation and serialization are the same descriptor-driven pass,
 * nothing can be silently dropped, coerced or read through a getter — the
 * result is exactly the validated bytes. With `{ allowFrozen: true }` frozen
 * containers are accepted (the ledger's boundary); the default is strict.
 */
export function keySortedJson(
  value: unknown,
  options?: { readonly allowFrozen?: boolean },
): string {
  const out: string[] = [];
  visit(value, "$", new Set<object>(), options?.allowFrozen === true, out);
  return out.join("");
}

/** Validates, then serializes. The safe default for untrusted input. */
export function canonicalJson(value: unknown): string {
  return keySortedJson(value);
}

/**
 * Descriptor-derived canonical snapshot: a deep copy of a validated value in
 * which every container is rebuilt by reading own data descriptors (so no
 * accessor anywhere is invoked) and objects become null-prototype objects
 * (so no inherited property can be looked up through the copy). Arrays are
 * rebuilt densely in index order. The copy is independent of the caller's
 * containers and has exactly the property set validation accepted — the same
 * bytes `canonicalJson` would produce — so hashing and storing can share one
 * snapshot. With `{ allowFrozen: true }` frozen containers are accepted and
 * copied like any other.
 */
export function canonicalSnapshot(
  value: unknown,
  options?: { readonly allowFrozen?: boolean },
): unknown {
  assertCanonicalJson(value, "$", options);
  return copyValidated(value);
}

/** Caller must have validated `value` (assertCanonicalJson) first. */
function copyValidated(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(copyValidated(Object.getOwnPropertyDescriptor(value, i)!.value));
    }
    return out;
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(value)) {
    out[name] = copyValidated(Object.getOwnPropertyDescriptor(value, name)!.value);
  }
  return out;
}
