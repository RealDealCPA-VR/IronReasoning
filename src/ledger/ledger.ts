import { createHash } from "node:crypto";
import { types } from "node:util";
import { assertCanonicalJson, canonicalSnapshot, keySortedJson } from "../shared/canonical-json.js";

/** Append-only in-memory ledger with persistence interfaces. */
export interface LedgerRecord {
  readonly seq: number;
  readonly ts: string;
  readonly runId: string;
  readonly type: string;
  readonly payload: unknown;
  /** Hash of the previous record; genesis records use "" (no prevHash). */
  readonly prevHash?: string;
  /** Chain hash of this record (canonical JSON, sha256-prefixed). */
  readonly hash?: string;
}

export interface LedgerPersistence {
  append(record: LedgerRecord): Promise<void>;
  load?(): Promise<readonly LedgerRecord[]>;
}

export class LedgerAppendOnlyError extends Error {
  constructor(
    seq: number,
    reason = "is not the next sequence",
    action: "append" | "hydrate" = "append",
  ) {
    super(
      action === "append"
        ? `ledger append rejected: sequence ${seq} ${reason}`
        : `ledger hydrate rejected: ${reason}`,
    );
    this.name = "LedgerAppendOnlyError";
  }
}

function chainHash(prevHash: string, record: Omit<LedgerRecord, "hash" | "prevHash">): string {
  // Inputs are validated/normalized before reaching this function (append
  // validates the runId/type contract and the payload, hydrate validates the
  // loaded record and derives descriptor-safe frozen copies), so the
  // descriptor-driven serializer is used: record containers may be frozen by
  // the time they are hashed (allowFrozen).
  const hex = createHash("sha256")
    .update(keySortedJson({ ...record, prevHash }, { allowFrozen: true }))
    .digest("hex");
  return `sha256:${hex}`;
}

const RECORD_KEYS: ReadonlySet<string> = new Set([
  "seq",
  "ts",
  "runId",
  "type",
  "payload",
  "prevHash",
  "hash",
]);

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * A hydrated payload must be canonical-JSON representable. Key insertion
 * order is deliberately NOT checked: hashing is key-sorted and
 * order-independent, so a payload that arrives in any key order still
 * verifies against its chain hash, and persistence layers are free to hand
 * back objects whose property order differs from the stored bytes. Frozen
 * containers are explicitly accepted: snapshots produced by this ledger
 * arrive frozen, and validation is descriptor-driven, so the writable flag
 * is relaxed for this boundary only (allowFrozen). No accessor and no
 * inherited `toJSON` is ever invoked: the canonical validator walks own data
 * descriptors only and rejects non-plain prototypes outright.
 */
function assertCanonicalPayload(payload: unknown): void {
  try {
    assertCanonicalJson(payload, "$", { allowFrozen: true });
  } catch (error) {
    throw new LedgerAppendOnlyError(
      0,
      `has a payload that is not canonical JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      "hydrate",
    );
  }
}

/**
 * Validates a loaded record's exact runtime shape before any hash math, by
 * inspecting its own property descriptors — never by reading its properties,
 * so a hostile getter never executes. Only the seven contract fields are
 * allowed (no extra top-level fields, none missing); accessor properties,
 * hidden (non-enumerable) fields, symbol keys, arrays and non-plain
 * prototypes are rejected. Frozen records are explicitly accepted: snapshots
 * produced by this ledger (and JSON persistence layers) are frozen, so the
 * writable flag is not required here. Returns a normalized plain copy built
 * from descriptor values; the caller's object is never stored.
 */
function validateRecordShape(value: unknown): Required<LedgerRecord> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LedgerAppendOnlyError(0, "loaded record is not a plain object", "hydrate");
  }
  const record = value as object;
  // Before any reflective operation: every Proxy internal method
  // (getPrototypeOf, ownKeys, getOwnPropertyDescriptor, ...) is a trap a
  // hostile record could use to observe or alter validation.
  if (types.isProxy(record)) {
    throw new LedgerAppendOnlyError(0, "loaded record is a Proxy", "hydrate");
  }
  const proto = Object.getPrototypeOf(record);
  if (proto !== Object.prototype && proto !== null) {
    throw new LedgerAppendOnlyError(0, "loaded record is not a plain object", "hydrate");
  }
  if (Object.getOwnPropertySymbols(record).length > 0) {
    throw new LedgerAppendOnlyError(0, "has a symbol-keyed property", "hydrate");
  }
  // Descriptor-driven copy: every own property must be an enumerable data
  // descriptor; its value is read off the descriptor, not the object. The
  // copy is null-prototype and every field is installed with
  // defineProperty, so an own enumerable "__proto__" key on the loaded
  // record becomes an ordinary data property here — it can neither mutate
  // the copy's prototype nor inject inherited values for the required
  // fields read below. Unknown keys are rejected before any field is read.
  const raw: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(record)) {
    const d = Object.getOwnPropertyDescriptor(record, name)!;
    if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
      throw new LedgerAppendOnlyError(0, `has an accessor property "${name}"`, "hydrate");
    }
    if (!d.enumerable) {
      throw new LedgerAppendOnlyError(
        0,
        `has a hidden (non-enumerable) field "${name}"`,
        "hydrate",
      );
    }
    Object.defineProperty(raw, name, { value: d.value, enumerable: true, writable: true });
  }
  const { seq, ts, runId, type, payload, prevHash, hash } = raw;
  const safeSeq = isSafePositiveInteger(seq) ? seq : 0;
  const extra = Object.keys(raw)
    .filter((key) => !RECORD_KEYS.has(key))
    .sort();
  if (extra.length > 0) {
    throw new LedgerAppendOnlyError(
      safeSeq,
      `has unexpected top-level field(s): ${extra.join(", ")}`,
      "hydrate",
    );
  }
  if (!isSafePositiveInteger(seq)) {
    throw new LedgerAppendOnlyError(
      safeSeq,
      "has a seq that is not a safe positive integer",
      "hydrate",
    );
  }
  if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) {
    throw new LedgerAppendOnlyError(safeSeq, "has a ts that is not a valid timestamp", "hydrate");
  }
  if (new Date(ts).toISOString() !== ts) {
    throw new LedgerAppendOnlyError(safeSeq, "has a ts that is not canonical ISO-8601", "hydrate");
  }
  if (typeof runId !== "string" || runId === "") {
    throw new LedgerAppendOnlyError(
      safeSeq,
      "has a runId that is not a non-empty string",
      "hydrate",
    );
  }
  if (typeof type !== "string" || type === "") {
    throw new LedgerAppendOnlyError(
      safeSeq,
      "has a type that is not a non-empty string",
      "hydrate",
    );
  }
  assertCanonicalPayload(payload);
  // One descriptor-derived copy of the validated payload: the ledger never
  // stores caller-owned structures. The snapshot is built from own data
  // descriptors (accessors are rejected, never invoked) and frozen before it
  // is hashed, so it cannot be reinterpreted afterwards. No structuredClone
  // and no second traversal of the caller's data happens after validation.
  const payloadCopy = deepFreezeSnapshot(canonicalSnapshot(payload, { allowFrozen: true }));
  if (typeof prevHash !== "string") {
    throw new LedgerAppendOnlyError(safeSeq, "has a prevHash that is not a string", "hydrate");
  }
  if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) {
    throw new LedgerAppendOnlyError(
      safeSeq,
      "has a hash that is not a sha256-prefixed 64-hex-character digest",
      "hydrate",
    );
  }
  return {
    seq,
    ts,
    runId,
    type,
    payload: payloadCopy,
    prevHash,
    hash,
  };
}

/**
 * Deep freeze of an already validated, ledger-owned copy: stored payloads
 * cannot be reinterpreted. The walk reads own data descriptors, never
 * properties, so it cannot invoke a getter.
 */
function deepFreezeSnapshot<T>(value: T): T {
  const freeze = (v: unknown): void => {
    if (v && typeof v === "object" && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const key of Object.getOwnPropertyNames(v)) {
        freeze(Object.getOwnPropertyDescriptor(v, key)!.value);
      }
    }
  };
  freeze(value);
  return value;
}

/**
 * Descriptor-validation of the outer `loaded` array itself, without ever
 * calling `map`, `forEach` or an indexed getter on it: a hostile container
 * (Proxy, sparse array, accessor elements, symbol- or extra-keyed array)
 * must be rejected before any element is touched. Frozen arrays are
 * accepted — `records()` snapshots, which hydrate must round-trip, are
 * frozen — but nothing else about the contract is relaxed.
 */
function validateLoadedRecords(loaded: readonly LedgerRecord[]): Required<LedgerRecord>[] {
  if (types.isProxy(loaded)) {
    throw new LedgerAppendOnlyError(0, "loaded records container is a Proxy", "hydrate");
  }
  if (!Array.isArray(loaded)) {
    throw new LedgerAppendOnlyError(0, "loaded records are not an array", "hydrate");
  }
  if (Object.getOwnPropertySymbols(loaded).length > 0) {
    throw new LedgerAppendOnlyError(
      0,
      "loaded records array has a symbol-keyed property",
      "hydrate",
    );
  }
  for (const name of Object.getOwnPropertyNames(loaded)) {
    if (name === "length") continue;
    if (!ARRAY_INDEX_RE.test(name) || Number(name) >= loaded.length) {
      throw new LedgerAppendOnlyError(
        0,
        `loaded records array has an unexpected own property "${name}"`,
        "hydrate",
      );
    }
    const d = Object.getOwnPropertyDescriptor(loaded, name)!;
    if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
      throw new LedgerAppendOnlyError(
        0,
        `loaded records array has an accessor at index ${name}`,
        "hydrate",
      );
    }
    if (!d.enumerable) {
      throw new LedgerAppendOnlyError(
        0,
        `loaded records array has a hidden (non-enumerable) element at index ${name}`,
        "hydrate",
      );
    }
  }
  const normalized: Required<LedgerRecord>[] = [];
  for (let i = 0; i < loaded.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(loaded, i)) {
      throw new LedgerAppendOnlyError(
        0,
        `loaded records array has a hole at index ${i}`,
        "hydrate",
      );
    }
    // Element values come off their own data descriptors, never an indexed
    // read, so no getter executes.
    const d = Object.getOwnPropertyDescriptor(loaded, i)!;
    if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
      throw new LedgerAppendOnlyError(
        0,
        `loaded records array has an accessor at index ${i}`,
        "hydrate",
      );
    }
    normalized.push(validateRecordShape(d.value));
  }
  return normalized;
}

export class Ledger {
  private log: LedgerRecord[] = [];
  /** Number of leading records already handed to persistence. */
  private flushedCount = 0;
  /** Serializes flushes: concurrent callers queue behind the in-flight flush. */
  private flushQueue: Promise<void> = Promise.resolve();
  /** Hydrate is only permitted while the ledger has seen no appends and no flush. */
  private appendedCount = 0;
  private flushBegun = false;

  constructor(private readonly persistence?: LedgerPersistence) {
    // persistence is optional; in-memory only when absent
  }

  get length(): number {
    return this.log.length;
  }

  append(runId: string, type: string, payload: unknown): LedgerRecord {
    // Same non-empty string contract hydrate enforces, checked before any
    // state is mutated or any hashing happens.
    if (typeof runId !== "string" || runId === "") {
      throw new TypeError("ledger append: runId must be a non-empty string");
    }
    if (typeof type !== "string" || type === "") {
      throw new TypeError("ledger append: type must be a non-empty string");
    }
    // Derive one descriptor-safe canonical copy of the payload — the same
    // pass rejects anything canonical JSON cannot represent (nested
    // undefined, non-finite numbers, functions, symbols, bigints, maps, ...)
    // without reading a property — then freeze it, so later mutations of the
    // original object cannot change the stored content and stored records
    // always satisfy hydrate's shape check.
    let storedPayload: unknown;
    try {
      storedPayload = deepFreezeSnapshot(canonicalSnapshot(payload));
    } catch (error) {
      throw new TypeError(
        `canonicalJson: payload is not representable as canonical JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.appendedCount++;
    const seq = this.log.length + 1;
    const prevHash = this.log.length > 0 ? (this.log[this.log.length - 1]!.hash ?? "") : "";
    const base = { seq, ts: new Date().toISOString(), runId, type, payload: storedPayload };
    const record: LedgerRecord = Object.freeze({
      ...base,
      prevHash,
      hash: chainHash(prevHash, base),
    });
    this.log.push(record);
    return record;
  }

  records(): readonly LedgerRecord[] {
    // Defensive snapshot: callers cannot splice, push into, or reorder the
    // live log; each record is already frozen.
    return Object.freeze([...this.log]);
  }

  /** Replaces the in-memory view from a loaded persistence snapshot (append-verified). */
  hydrate(loaded: readonly LedgerRecord[]): void {
    if (this.flushBegun) {
      throw new LedgerAppendOnlyError(
        this.log.length + 1,
        "a flush lifecycle has begun; hydrate is only permitted on a pristine ledger before any flush",
        "hydrate",
      );
    }
    if (this.appendedCount > 0) {
      throw new LedgerAppendOnlyError(
        this.log.length + 1,
        "the ledger already has appended records; hydrate is only permitted on a pristine ledger before any append",
        "hydrate",
      );
    }
    // Validate the outer array descriptor-first (no map, no indexed reads),
    // then each record's runtime shape, then verify the chain.
    const normalized = validateLoadedRecords(loaded);
    for (let i = 0; i < normalized.length; i++) {
      const record = normalized[i]!;
      if (record.seq !== i + 1) throw new LedgerAppendOnlyError(record.seq);
      const expectedPrevHash = i === 0 ? "" : normalized[i - 1]!.hash;
      if (record.prevHash !== expectedPrevHash) {
        throw new LedgerAppendOnlyError(
          record.seq,
          "has a prevHash that does not match the prior record",
        );
      }
      const expected = chainHash(expectedPrevHash, {
        seq: record.seq,
        ts: record.ts,
        runId: record.runId,
        type: record.type,
        payload: record.payload,
      });
      if (record.hash !== expected) {
        throw new LedgerAppendOnlyError(record.seq, "has a chain hash that does not verify");
      }
    }
    // Freeze only after the whole chain verifies: the outer array and each
    // normalized record (whose payload is already an independent frozen
    // descriptor snapshot derived during validation) become immutable.
    // Caller-owned data is never re-traversed or cloned here.
    for (const record of normalized) Object.freeze(record);
    this.log = normalized;
    // Loaded records are already persisted; flush must not replay them.
    this.flushedCount = normalized.length;
  }

  async flush(): Promise<void> {
    this.flushBegun = true;
    if (!this.persistence) return;
    // Serialize: concurrent callers queue behind the in-flight flush instead
    // of interleaving appends. A failed flush must not poison later ones.
    const run = this.flushQueue.then(async () => {
      // Snapshot the end so records appended while we await below are left
      // for a later flush; they are only marked persisted once written.
      const end = this.log.length;
      while (this.flushedCount < end) {
        const record = this.log[this.flushedCount]!;
        await this.persistence!.append(record);
        // Advance only after the append actually resolved: a partial failure
        // resumes from the first unwritten record on the next flush.
        this.flushedCount++;
      }
    });
    this.flushQueue = run.catch(() => {});
    await run;
  }
}
