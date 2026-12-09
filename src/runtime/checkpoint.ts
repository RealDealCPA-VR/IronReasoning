/**
 * Checkpoint interfaces and an in-memory store.
 *
 * A checkpoint is an opaque JSON snapshot of run state; the runtime
 * records one after each completed node. Persistence backends
 * (file, sqlite, ...) implement CheckpointStore.
 */

import { types } from "node:util";

export interface Checkpoint {
  readonly runId: string;
  readonly nodeId: string;
  readonly seq: number;
  readonly state: unknown;
  readonly createdAt: string;
}

export interface CheckpointStore {
  save(checkpoint: Checkpoint): Promise<void> | void;
  latest(runId: string): Promise<Checkpoint | undefined> | Checkpoint | undefined;
  list(runId: string): Promise<Checkpoint[]> | Checkpoint[];
  /**
   * Convenience only: the Scheduler does NOT call this. The scheduler builds
   * its own per-run monotonic checkpoints (seq starting at 1) and persists
   * them with `save`, so a store implementing only save/latest/list is
   * sufficient.
   */
  record?(runId: string, nodeId: string, state: unknown): Checkpoint;
}

/** Freezes a value and every nested object/array (cycle-safe). */
function deepFreeze(value: unknown, seen: Set<object>): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v, seen);
}

/** Hard bound on nested depth and total properties of a checkpoint state. */
const STATE_MAX_DEPTH = 64;
const STATE_MAX_PROPERTIES = 100_000;
/** Hard bound on array length: a huge sparse array is refused before any
 * key enumeration walks it. */
const STATE_MAX_ARRAY_LENGTH = 100_000;

/**
 * Descriptor-safe validation that `value` is plain data: no Proxy, no
 * accessor property, no function, no symbol key, within bounds. Every
 * property is read exclusively through Object.getOwnPropertyDescriptor /
 * getOwnPropertyNames, so no getter, setter or Proxy trap ever executes
 * and nothing hostile is ever cloned.
 */
function assertPlainData(
  value: unknown,
  label: string,
  seen: Set<object>,
  depth: number,
  counter: { properties: number },
): void {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function") throw new TypeError(`${label} must not be a function`);
    if (typeof value === "symbol") throw new TypeError(`${label} must not be a symbol`);
    return;
  }
  if (types.isProxy(value)) throw new TypeError(`${label} must not be a Proxy`);
  if (seen.has(value)) return; // cycles are fine: structuredClone handles them
  seen.add(value);
  if (depth > STATE_MAX_DEPTH) throw new TypeError(`${label} exceeds the nested depth bound`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    throw new TypeError(`${label} must be plain data (Object, Array or null prototype)`);
  }
  if (Array.isArray(value)) {
    // The standard array `length` is an own NON-enumerable data property, so
    // it must not be treated as a hostile hidden property. It is validated
    // (and bounded) here through its own descriptor — never read directly —
    // and excluded from the per-property loop below. Anything else
    // non-enumerable on an array is still refused.
    const len = Object.getOwnPropertyDescriptor(value, "length");
    if (
      len === undefined ||
      len.get !== undefined ||
      len.set !== undefined ||
      !Number.isSafeInteger(len.value) ||
      (len.value as number) < 0 ||
      (len.value as number) > STATE_MAX_ARRAY_LENGTH
    ) {
      throw new TypeError(`${label} carries an invalid or unbounded array length`);
    }
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${label} must not carry symbol-keyed properties`);
  }
  const names = Object.getOwnPropertyNames(value);
  if ((counter.properties += names.length) > STATE_MAX_PROPERTIES) {
    throw new TypeError(`${label} exceeds the property bound`);
  }
  for (const name of names) {
    if (Array.isArray(value) && name === "length") continue; // validated above
    const d = Object.getOwnPropertyDescriptor(value, name);
    if (d === undefined) continue; // accessor on an array hole
    if (d.get !== undefined || d.set !== undefined) {
      throw new TypeError(`${label} carries an accessor property '${name}'`);
    }
    if (!d.enumerable) throw new TypeError(`${label} carries a non-enumerable property '${name}'`);
    assertPlainData(d.value, `${label}.${name}`, seen, depth + 1, counter);
  }
}

/**
 * Reads an own data property of a string type without ever invoking an
 * accessor or a Proxy trap: undefined when the property is absent, an
 * accessor or not a string.
 */
function readOwnString(container: object, key: string): string | undefined {
  const d = Object.getOwnPropertyDescriptor(container, key);
  if (d === undefined || d.get !== undefined || d.set !== undefined) return undefined;
  return typeof d.value === "string" && d.value.length > 0 ? d.value : undefined;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly byRun = new Map<string, Checkpoint[]>();
  private seq = 0;

  save(checkpoint: Checkpoint): void {
    if (checkpoint === null || typeof checkpoint !== "object") {
      throw new TypeError("checkpoint must be an object");
    }
    if (types.isProxy(checkpoint)) {
      throw new TypeError("checkpoint must not be a Proxy");
    }
    // Fields are read off own DATA descriptors only: a hostile checkpoint
    // carrying an accessor runId or a Proxy state can never cause a getter
    // or a trap to execute here, and a missing or non-string runId is
    // rejected instead of being coerced into a map key.
    const runId = readOwnString(checkpoint, "runId");
    const nodeId = readOwnString(checkpoint, "nodeId");
    const createdAt = Object.getOwnPropertyDescriptor(checkpoint, "createdAt");
    const seq = Object.getOwnPropertyDescriptor(checkpoint, "seq");
    // State is read ONCE through its own data descriptor: a missing or
    // accessor state property is rejected, and only the descriptor's value
    // is ever validated and cloned. `checkpoint.state` is never evaluated
    // directly in this method, so a top-level state getter executes zero
    // times and a Proxy state is never touched via a plain get.
    const state = Object.getOwnPropertyDescriptor(checkpoint, "state");
    if (state === undefined || state.get !== undefined || state.set !== undefined) {
      throw new TypeError("checkpoint state must be a data property");
    }
    if (runId === undefined) throw new TypeError("checkpoint runId must be a non-empty string");
    if (nodeId === undefined) throw new TypeError("checkpoint nodeId must be a non-empty string");
    if (
      seq === undefined ||
      seq.get !== undefined ||
      seq.set !== undefined ||
      !Number.isSafeInteger(seq.value)
    ) {
      throw new TypeError("checkpoint seq must be a safe integer data property");
    }
    if (
      createdAt === undefined ||
      createdAt.get !== undefined ||
      createdAt.set !== undefined ||
      typeof createdAt.value !== "string"
    ) {
      throw new TypeError("checkpoint createdAt must be a string data property");
    }
    // The descriptor value is validated plain-data BEFORE cloning: the clone itself can
    // then never execute a getter (structuredClone invokes them) or trip a
    // Proxy trap (it rejects Proxies, but only after the fact and with
    // host-dependent error paths).
    assertPlainData(state.value, "checkpoint state", new Set(), 0, {
      properties: 0,
    });
    // Project style (cf. compile.ts, FailClosedPolicy): the store keeps a
    // deep-cloned, deep-frozen copy, so later mutation of the caller's
    // checkpoint object or its state can never change what was stored.
    const stored = structuredClone({
      runId,
      nodeId,
      seq: seq.value,
      createdAt: createdAt.value,
      state: state.value,
    }) as Checkpoint;
    deepFreeze(stored, new Set());
    // The map key is the VALIDATED runId read from the stored copy, so the
    // key and the stored runId are the same string by construction.
    const key = stored.runId;
    const list = this.byRun.get(key) ?? [];
    list.push(stored);
    this.byRun.set(key, list);
  }

  latest(runId: string): Checkpoint | undefined {
    const list = this.byRun.get(runId);
    return list?.[list.length - 1];
  }

  list(runId: string): Checkpoint[] {
    return [...(this.byRun.get(runId) ?? [])];
  }

  /** Build a checkpoint with monotonic sequence and timestamp. */
  record(runId: string, nodeId: string, state: unknown): Checkpoint {
    this.seq += 1;
    const cp: Checkpoint = {
      runId,
      nodeId,
      seq: this.seq,
      state,
      createdAt: new Date().toISOString(),
    };
    this.save(cp);
    return cp;
  }
}
