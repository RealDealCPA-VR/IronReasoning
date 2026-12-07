import { describe, expect, it } from "vitest";
import { Ledger, LedgerAppendOnlyError, type LedgerRecord } from "../src/ledger/ledger.js";

/** Builds a fully hashed record chain through a real ledger. */
function chain(entries: Array<[type: string, payload: unknown]>): LedgerRecord[] {
  const src = new Ledger();
  for (const [type, payload] of entries) src.append("run-1", type, payload);
  return [...src.records()];
}

describe("append-only ledger", () => {
  it("assigns monotonically increasing sequences and freezes records", () => {
    const ledger = new Ledger();
    const r1 = ledger.append("run-1", "step-start", { node: "a" });
    const r2 = ledger.append("run-1", "step-end", { node: "a" });
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(ledger.records().length).toBe(2);
    expect(() => {
      (ledger.records()[0]! as { seq: number }).seq = 99;
    }).toThrow();
  });

  it("does not store the caller's payload by reference (original-payload mutation)", () => {
    const ledger = new Ledger();
    const payload = { node: "a", tags: ["x"] };
    const record = ledger.append("run-1", "step-start", payload);
    payload.node = "MUTATED";
    payload.tags.push("MUTATED");
    expect(record.payload).toEqual({ node: "a", tags: ["x"] });
    expect(record.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The stored record still verifies against its own hash.
    expect(() => new Ledger().hydrate([record])).not.toThrow();
  });

  it("deep-freezes nested values so stored payloads are immutable", () => {
    const ledger = new Ledger();
    const record = ledger.append("run-1", "step-start", {
      outer: { inner: { deep: 1 } },
      list: [{ item: 2 }],
    });
    const payload = record.payload as {
      outer: { inner: { deep: number } };
      list: Array<{ item: number }>;
    };
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.outer)).toBe(true);
    expect(Object.isFrozen(payload.outer.inner)).toBe(true);
    expect(Object.isFrozen(payload.list)).toBe(true);
    expect(Object.isFrozen(payload.list[0])).toBe(true);
    expect(() => {
      (payload.outer.inner as { deep: number }).deep = 99;
    }).toThrow();
    expect(() => {
      payload.list[0]!.item = 99;
    }).toThrow();
  });

  it("rejects payloads that canonical JSON cannot represent", () => {
    const ledger = new Ledger();
    expect(() => ledger.append("run-1", "step-start", undefined)).toThrow(TypeError);
  });

  it("hydrates only strictly ordered snapshots and re-verifies hashes", () => {
    const ledger = new Ledger();
    const records = chain([
      ["run-start", null],
      ["step-start", null],
    ]);
    ledger.hydrate(records);
    expect(ledger.length).toBe(2);

    const gap = new Ledger();
    expect(() => gap.hydrate([records[0]!, { ...records[1]!, seq: 3 }])).toThrow(
      LedgerAppendOnlyError,
    );
  });

  it("rejects hashless records on hydrate", () => {
    const [withHash] = chain([["run-start", null]]);
    const hashless = { ...withHash, hash: undefined };
    expect(() => new Ledger().hydrate([hashless as unknown as LedgerRecord])).toThrow(
      LedgerAppendOnlyError,
    );
  });

  it("rejects records whose prevHash does not match the prior record", () => {
    const records = chain([
      ["run-start", null],
      ["step-start", null],
    ]);
    const broken = { ...records[1]!, prevHash: "sha256:" + "0".repeat(64) };
    expect(() => new Ledger().hydrate([records[0]!, broken])).toThrow(LedgerAppendOnlyError);

    // A genesis record must carry no prevHash.
    const forgedGenesis = { ...records[1]! };
    expect(() => new Ledger().hydrate([forgedGenesis])).toThrow(LedgerAppendOnlyError);
  });

  it("rejects records whose own hash does not verify", () => {
    const records = chain([
      ["run-start", null],
      ["step-start", { x: 1 }],
    ]);
    const tampered = { ...records[1]!, payload: { x: 999 } };
    expect(() => new Ledger().hydrate([records[0]!, tampered])).toThrow(LedgerAppendOnlyError);
  });

  it("rejects records with extra top-level fields on hydrate", () => {
    const [record] = chain([["run-start", { x: 1 }]]);
    const extra = { ...record, source: "backfill", note: 1 };
    expect(() => new Ledger().hydrate([extra as unknown as LedgerRecord])).toThrow(
      LedgerAppendOnlyError,
    );
    expect(() => new Ledger().hydrate([extra as unknown as LedgerRecord])).toThrow(
      /unexpected top-level field\(s\): note, source/,
    );
  });

  it("rejects records whose primitive fields have invalid runtime types", () => {
    const [base] = chain([["run-start", { x: 1 }]]);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["seq zero", { seq: 0 }],
      ["seq fractional", { seq: 1.5 }],
      ["seq NaN", { seq: Number.NaN }],
      ["ts unparseable", { ts: "not-a-date" }],
      ["ts non-canonical", { ts: "2026-01-01" }],
      ["ts number", { ts: 1735689600000 }],
      ["runId empty", { runId: "" }],
      ["runId number", { runId: 7 }],
      ["type empty", { type: "" }],
      ["payload undefined", { payload: undefined }],
      ["payload Date", { payload: { at: new Date(0) } }],
      ["payload bigint", { payload: { n: 1n } }],
      ["prevHash number", { prevHash: 0 }],
      ["hash wrong prefix", { hash: "md5:abc" }],
      ["hash missing", { hash: undefined }],
    ];
    for (const [label, patch] of cases) {
      const broken = { ...base, ...patch } as unknown as LedgerRecord;
      expect(() => new Ledger().hydrate([broken]), label).toThrow(LedgerAppendOnlyError);
    }
  });

  it("hydrates payloads in any key insertion order (hash is key-sorted)", () => {
    const [record] = chain([["run-start", { z: 1, a: 2 }]]);
    // Key order is no longer part of the contract: chain hashing is
    // key-sorted, so an unsorted payload still verifies and hydrates.
    const reordered = { ...record, payload: { z: 1, a: 2 } };
    expect(() => new Ledger().hydrate([reordered as LedgerRecord])).not.toThrow();
    expect(() =>
      new Ledger().hydrate([{ ...record, payload: { a: 2, z: 1 } } as LedgerRecord]),
    ).not.toThrow();
  });

  it("stores a normalized copy of validated fields, never the caller's object", () => {
    const records = chain([["run-start", { a: 1 }]]);
    const caller = structuredClone(records[0]!) as LedgerRecord;
    const ledger = new Ledger();
    ledger.hydrate([caller]);
    (caller as { runId: string }).runId = "TAMPERED";
    (caller.payload as { a: number }).a = 99;
    expect(ledger.records()[0]!.runId).toBe("run-1");
    expect(ledger.records()[0]!.payload).toEqual({ a: 1 });
    expect(ledger.records()[0]!.hash).toBe(records[0]!.hash);
  });

  it("deep-clones and freezes records loaded by hydrate", () => {
    const records = chain([["run-start", { a: { b: 1 } }]]);
    const ledger = new Ledger();
    ledger.hydrate(records);
    const loaded = ledger.records()[0]!.payload as { a: { b: number } };
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.a)).toBe(true);
    expect(() => {
      (loaded.a as { b: number }).b = 99;
    }).toThrow();
    // Mutating a mutable structured clone of the input afterwards must not
    // corrupt the ledger: the stored record is an independent deep clone.
    const scratch = structuredClone(records) as LedgerRecord[];
    (scratch[0]!.payload as { a: { b: number } }).a = { b: 42 };
    expect((ledger.records()[0]!.payload as { a: { b: number } }).a).toEqual({ b: 1 });
  });

  it("flushes to persistence in order", async () => {
    const persisted: Array<{ seq: number }> = [];
    const ledger = new Ledger({
      append: async (record) => {
        persisted.push({ seq: record.seq });
      },
    });
    ledger.append("run-1", "run-start", null);
    ledger.append("run-1", "step-end", null);
    await ledger.flush();
    expect(persisted.map((r) => r.seq)).toEqual([1, 2]);
  });

  it("flushes only records not yet persisted (non-replaying offset)", async () => {
    const persisted: number[] = [];
    const ledger = new Ledger({
      append: async (record) => {
        persisted.push(record.seq);
      },
    });
    ledger.append("run-1", "run-start", null);
    await ledger.flush();
    ledger.append("run-1", "step-end", null);
    await ledger.flush();
    await ledger.flush(); // idempotent: nothing new, nothing replayed
    expect(persisted).toEqual([1, 2]);
  });

  it("does not replay hydrated records on flush", async () => {
    const persisted: number[] = [];
    const ledger = new Ledger({
      append: async (record) => {
        persisted.push(record.seq);
      },
    });
    ledger.hydrate(
      chain([
        ["run-start", null],
        ["step-start", null],
      ]),
    );
    await ledger.flush();
    expect(persisted).toEqual([]);
    ledger.append("r", "new", null);
    await ledger.flush();
    expect(persisted).toEqual([3]);
  });

  it("advances the persisted offset per record so partial failure resumes", async () => {
    const persisted: number[] = [];
    let seq2FailedOnce = false;
    const ledger = new Ledger({
      append: async (record) => {
        // Sequence 2 fails exactly once; a retry (or later write) succeeds.
        if (record.seq === 2 && !seq2FailedOnce) {
          seq2FailedOnce = true;
          throw new Error("storage down");
        }
        persisted.push(record.seq);
      },
    });
    ledger.append("run-1", "a", null);
    ledger.append("run-1", "b", null);
    ledger.append("run-1", "c", null);
    await expect(ledger.flush()).rejects.toThrow("storage down");
    expect(persisted).toEqual([1]); // record 1 counted, 2/3 not marked persisted

    // Recovery: the next flush resumes from record 2, no replays of record 1.
    ledger.append("run-1", "d", null);
    await ledger.flush();
    expect(persisted).toEqual([1, 2, 3, 4]);
  });

  it("refuses to hydrate after any append (append-first lifecycle is fixed)", () => {
    const ledger = new Ledger();
    ledger.append("run-1", "run-start", null);
    const records = chain([["run-start", null]]);
    const snapshot = structuredClone(records);
    expect(() => ledger.hydrate(snapshot)).toThrow(LedgerAppendOnlyError);
    expect(() => ledger.hydrate(records)).toThrow(/pristine ledger/);
    // The refusal must not corrupt state: records are untouched.
    expect(ledger.length).toBe(1);
  });

  it("refuses to hydrate once a flush lifecycle has begun", async () => {
    const persisted: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ledger = new Ledger({
      append: async (record) => {
        await gate;
        persisted.push(record.seq);
      },
    });
    ledger.append("run-1", "a", null);
    const flush = ledger.flush(); // begins the flush lifecycle (held in-flight)
    const records = chain([["run-start", null]]);
    expect(() => ledger.hydrate(records)).toThrow(LedgerAppendOnlyError);
    expect(() => ledger.hydrate(records)).toThrow(/flush lifecycle/);
    release();
    await flush;
    expect(persisted).toEqual([1]);
    // After the flush completes, hydrate is still refused: the ledger is
    // no longer pristine.
    expect(() => ledger.hydrate(records)).toThrow(LedgerAppendOnlyError);
  });

  it("serializes concurrent flushes without duplicating appends", async () => {
    const persisted: number[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    const ledger = new Ledger({
      append: async (record) => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        persisted.push(record.seq);
        inFlight--;
      },
    });
    ledger.append("run-1", "a", null);
    ledger.append("run-1", "b", null);
    await Promise.all([ledger.flush(), ledger.flush(), ledger.flush()]);
    expect(maxConcurrent).toBe(1);
    expect(persisted).toEqual([1, 2]);
  });

  it("does not mark records appended during an awaited flush as persisted unless written", async () => {
    const persisted: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ledger = new Ledger({
      append: async (record) => {
        if (record.seq === 1) await gate; // hold record 1 mid-await
        persisted.push(record.seq);
      },
    });
    ledger.append("run-1", "a", null);
    const first = ledger.flush();
    await Promise.resolve();
    ledger.append("run-1", "b", null);
    const second = ledger.flush();
    release();
    await Promise.all([first, second]);
    // Record 2 was written exactly once, in order, and the ledger agrees.
    expect(persisted).toEqual([1, 2]);
    expect(ledger.length).toBe(2);
    await ledger.flush(); // idempotent afterwards
    expect(persisted).toEqual([1, 2]);
  });

  it("returns defensive frozen snapshots of the log", () => {
    const ledger = new Ledger();
    ledger.append("r", "t", { a: 1 });
    const snapshot = ledger.records();
    expect(() => (snapshot as unknown[]).push({})).toThrow();
    expect(ledger.records().length).toBe(1);
  });

  it("never invokes record accessors while validating: rejected without execution", () => {
    const [base] = chain([["run-start", { a: 1 }]]);
    let calls = 0;
    const hostile = { ...base } as Record<string, unknown>;
    Object.defineProperty(hostile, "type", {
      get: () => {
        calls++;
        return "step-start";
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => new Ledger().hydrate([hostile as unknown as LedgerRecord])).toThrow(
      /accessor property "type"/,
    );
    expect(calls).toBe(0);
  });

  it("descriptor-validates the outer loaded array: proxies rejected before any trap", () => {
    const records = chain([["run-start", { a: 1 }]]);
    let traps = 0;
    const proxied = new Proxy(records, {
      get: (t, k, r) => {
        traps++;
        return Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor: (t, k) => {
        traps++;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      ownKeys: (t) => {
        traps++;
        return Reflect.ownKeys(t);
      },
    });
    expect(() => new Ledger().hydrate(proxied as unknown as LedgerRecord[])).toThrow(/Proxy/);
    expect(traps).toBe(0);
  });

  it("rejects record proxies via util.types.isProxy before getPrototypeOf or any trap", () => {
    const [base] = chain([["run-start", { a: 1 }]]);
    let traps = 0;
    const hostile = new Proxy(structuredClone(base!), {
      getPrototypeOf: (t) => {
        traps++;
        return Object.getPrototypeOf(t);
      },
      ownKeys: (t) => {
        traps++;
        return Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor: (t, k) => {
        traps++;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    expect(() => new Ledger().hydrate([hostile as unknown as LedgerRecord])).toThrow(
      /loaded record is a Proxy/,
    );
    expect(traps).toBe(0);
  });

  it("never invokes an inherited toJSON on append or hydrate", () => {
    let appendCalls = 0;
    const proto = {
      toJSON: () => {
        appendCalls++;
        return 1;
      },
    };
    const ledger = new Ledger();
    const payload = Object.create(proto) as Record<string, unknown>;
    payload["a"] = 1;
    expect(() => ledger.append("run-1", "t", payload)).toThrow(TypeError);
    expect(appendCalls).toBe(0);

    let hydrateCalls = 0;
    const hydrateProto = {
      toJSON: () => {
        hydrateCalls++;
        return 1;
      },
    };
    const hostilePayload = Object.create(hydrateProto) as Record<string, unknown>;
    hostilePayload["a"] = 1;
    const [base] = chain([["run-start", null]]);
    const hostile = { ...base, payload: hostilePayload } as unknown as LedgerRecord;
    expect(() => new Ledger().hydrate([hostile])).toThrow(/not a plain object/);
    expect(hydrateCalls).toBe(0);
  });

  it("round-trips unsorted-key and integer-like-key payloads", () => {
    const src = new Ledger();
    const r1 = src.append("run-1", "a", { z: 1, a: 2, m: { b: 1, a: [3, 1, 2] } });
    const r2 = src.append("run-1", "b", { 10: "x", 2: "y", 1: "z" });
    const restored = new Ledger();
    expect(() => restored.hydrate(src.records())).not.toThrow();
    expect(restored.records()[0]!.hash).toBe(r1.hash);
    expect(restored.records()[1]!.hash).toBe(r2.hash);
    expect(restored.records()[1]!.payload).toEqual({ 1: "z", 2: "y", 10: "x" });
    // A third generation still verifies byte-for-byte.
    expect(() => new Ledger().hydrate(restored.records())).not.toThrow();
  });

  it("rejects holes, accessors, symbols, non-arrays and extra properties on the loaded array", () => {
    const records = chain([
      ["run-start", { a: 1 }],
      ["step-end", { a: 2 }],
    ]);
    expect(() => new Ledger().hydrate(records[0] as unknown as LedgerRecord[])).toThrow(
      /not an array/,
    );

    const holed = [records[0]!] as unknown[];
    (holed as { length: number }).length = 2; // creates a hole at index 1
    expect(() => new Ledger().hydrate(holed as unknown as LedgerRecord[])).toThrow(
      /hole at index 1/,
    );

    const extra = [...records] as unknown as Record<string, unknown>;
    extra["extra"] = true;
    expect(() => new Ledger().hydrate(extra as unknown as LedgerRecord[])).toThrow(
      /unexpected own property "extra"/,
    );

    const symboled = [...records];
    (symboled as unknown as Record<PropertyKey, unknown>)[Symbol("k")] = 1;
    expect(() => new Ledger().hydrate(symboled as unknown as LedgerRecord[])).toThrow(
      /symbol-keyed/,
    );

    let calls = 0;
    const accessorArray = [...records];
    Object.defineProperty(accessorArray, "0", {
      get: () => {
        calls++;
        return records[0];
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => new Ledger().hydrate(accessorArray as unknown as LedgerRecord[])).toThrow(
      /accessor at index 0/,
    );
    expect(calls).toBe(0);
  });

  it("append derives its stored copy via descriptors and never invokes payload getters", () => {
    const ledger = new Ledger();
    let calls = 0;
    const payload: Record<string, unknown> = {};
    Object.defineProperty(payload, "x", {
      get: () => {
        calls++;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    expect(() => ledger.append("run-1", "t", payload)).toThrow(TypeError);
    expect(calls).toBe(0);
  });

  it("never invokes nested payload accessors while validating", () => {
    const [base] = chain([["run-start", null]]);
    let calls = 0;
    const inner: Record<string, unknown> = {};
    Object.defineProperty(inner, "x", {
      get: () => {
        calls++;
        return 1;
      },
      enumerable: true,
      configurable: true,
    });
    const hostile = { ...base, payload: { inner } } as unknown as LedgerRecord;
    expect(() => new Ledger().hydrate([hostile])).toThrow(/accessor/);
    expect(calls).toBe(0);
  });

  it("rejects hidden non-enumerable record fields and symbol-keyed records", () => {
    const [base] = chain([["run-start", { a: 1 }]]);
    const hidden = { ...base } as Record<string, unknown>;
    Object.defineProperty(hidden, "source", {
      value: "backfill",
      enumerable: false,
      configurable: true,
    });
    expect(() => new Ledger().hydrate([hidden as unknown as LedgerRecord])).toThrow(
      /non-enumerable/,
    );
    const symboled = { ...base } as Record<PropertyKey, unknown>;
    symboled[Symbol("k")] = 1;
    expect(() => new Ledger().hydrate([symboled as unknown as LedgerRecord])).toThrow(
      /symbol-keyed/,
    );
  });

  it("rejects records with a non-plain or null-ish hostile prototype", () => {
    const [base] = chain([["run-start", { a: 1 }]]);
    const hostile = Object.assign(Object.create({ evil: true }), base);
    expect(() => new Ledger().hydrate([hostile as unknown as LedgerRecord])).toThrow(
      /not a plain object/,
    );
  });

  it("rejects sparse-array payloads without reading holes", () => {
    const [base] = chain([["run-start", { a: 1 }]]);
    const sparse: unknown[] = new Array(2);
    sparse[0] = 1;
    const hostile = { ...base, payload: { list: sparse } } as unknown as LedgerRecord;
    expect(() => new Ledger().hydrate([hostile])).toThrow(/sparse array hole/);
  });

  it("round-trips frozen ledger snapshots (frozen records hydrate and re-verify)", () => {
    const src = new Ledger();
    src.append("run-1", "run-start", { nested: { deep: [1, { x: 2 }] } });
    src.append("run-1", "step-end", null);
    const snapshot = src.records(); // frozen array, frozen records, frozen payload
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0]!.payload)).toBe(true);
    const restored = new Ledger();
    expect(() => restored.hydrate(snapshot)).not.toThrow();
    expect(restored.records()[1]!.hash).toBe(snapshot[1]!.hash);
    expect(() => new Ledger().hydrate(restored.records())).not.toThrow();
  });

  it("append enforces the non-empty runId/type contract before any state change or hashing", () => {
    const ledger = new Ledger();
    ledger.append("run-1", "a", null);
    expect(() => ledger.append("", "a", null)).toThrow(TypeError);
    expect(() => ledger.append("run-1", "", null)).toThrow(TypeError);
    expect(() => ledger.append(42 as unknown as string, "a", null)).toThrow(TypeError);
    expect(() => ledger.append("run-1", 7 as unknown as string, null)).toThrow(TypeError);
    // No state was incremented by the rejections.
    expect(ledger.length).toBe(1);
    const next = ledger.append("run-1", "b", null);
    expect(next.seq).toBe(2);
    expect(next.prevHash).toBe(ledger.records()[0]!.hash);
    expect(() => new Ledger().hydrate(ledger.records())).not.toThrow();
  });

  it("chains record hashes and verifies them on hydrate", () => {
    const ledger = new Ledger();
    const r1 = ledger.append("run", "a", { x: 1 });
    const r2 = ledger.append("run", "b", { x: 2 });
    expect(r1.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(r1.prevHash).toBe("");
    expect(r2.prevHash).toBe(r1.hash);

    expect(() => new Ledger().hydrate([r1, r2])).not.toThrow();
  });

  it("hydrates the frozen snapshot returned by records()", () => {
    const src = new Ledger();
    src.append("run-1", "step-start", { a: { b: [1, 2] } });
    src.append("run-1", "step-end", null);
    const snapshot = src.records(); // frozen array of frozen records
    const restored = new Ledger();
    expect(() => restored.hydrate(snapshot)).not.toThrow();
    expect(restored.records()).toEqual(snapshot);
    // The restored chain still verifies byte-for-byte against its hashes.
    expect(restored.records()[0]!.hash).toBe(snapshot[0]!.hash);
    expect(Object.isFrozen(restored.records()[0]!.payload)).toBe(true);
  });

  it("rejects an own enumerable __proto__ record field without executing anything", () => {
    // A hostile record whose own "__proto__" data property supplies the
    // required fields: the copy step must treat "__proto__" as an ordinary
    // key, so the record is rejected (unexpected field) and the hostile
    // proto object is never consulted for inherited required fields.
    let protoReads = 0;
    const hostileProto = {
      get seq() {
        protoReads += 1;
        return 1;
      },
      get ts() {
        protoReads += 1;
        return "2026-01-01T00:00:00.000Z";
      },
      get runId() {
        protoReads += 1;
        return "run-1";
      },
      get type() {
        protoReads += 1;
        return "step-start";
      },
      get payload() {
        protoReads += 1;
        return null;
      },
      get prevHash() {
        protoReads += 1;
        return "";
      },
      get hash() {
        protoReads += 1;
        return "sha256:" + "0".repeat(64);
      },
    };
    const hostile: Record<string, unknown> = { payload: { injected: true } };
    Object.defineProperty(hostile, "__proto__", {
      value: hostileProto,
      enumerable: true,
      writable: true,
    });
    expect(() => new Ledger().hydrate([hostile as unknown as LedgerRecord])).toThrow(
      /unexpected top-level field\(s\): __proto__/,
    );
    expect(protoReads).toBe(0);
    // Even a record whose own "__proto__" is the only property must not be
    // validated through the injected prototype chain.
    const bare: Record<string, unknown> = {};
    Object.defineProperty(bare, "__proto__", {
      value: hostileProto,
      enumerable: true,
      writable: true,
    });
    expect(() => new Ledger().hydrate([bare as unknown as LedgerRecord])).toThrow(
      /unexpected top-level field\(s\): __proto__/,
    );
    expect(protoReads).toBe(0);
  });
});
