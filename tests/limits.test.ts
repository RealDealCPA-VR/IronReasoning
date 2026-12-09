import { describe, expect, it } from "vitest";

import { GLOBAL_LIMIT_BOUNDS, validateLimitsWithinBounds } from "../src/domain/limits.js";

const VALID_LIMITS = {
  maxLoopIterations: 1,
  maxUnits: 1,
  maxRetriesPerUnit: 1,
  maxRunTimeMs: 1,
} as const;

const NUMERIC_FIELDS = [
  "maxLoopIterations",
  "maxUnits",
  "maxRetriesPerUnit",
  "maxRunTimeMs",
] as const;

type NumericField = (typeof NUMERIC_FIELDS)[number];

function limitsWith(field: NumericField, value: number): Record<NumericField, number> {
  return { ...VALID_LIMITS, [field]: value };
}

describe("validateLimitsWithinBounds", () => {
  it("accepts valid minimum limits with no money cap", () => {
    expect(validateLimitsWithinBounds({ ...VALID_LIMITS })).toEqual([]);
  });

  it("accepts limits exactly at every global bound", () => {
    expect(
      validateLimitsWithinBounds({
        maxLoopIterations: GLOBAL_LIMIT_BOUNDS.maxLoopIterations,
        maxUnits: GLOBAL_LIMIT_BOUNDS.maxUnits,
        maxRetriesPerUnit: GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit,
        maxRunTimeMs: GLOBAL_LIMIT_BOUNDS.maxRunTimeMs,
      }),
    ).toEqual([]);
  });

  it("accepts a zero money cap as a deny-spend limit", () => {
    expect(validateLimitsWithinBounds({ ...VALID_LIMITS, maxRunMoney: "0" })).toEqual([]);
    expect(validateLimitsWithinBounds({ ...VALID_LIMITS, maxRunMoney: "0.00" })).toEqual([]);
  });

  it("accepts a money cap exactly at its bound", () => {
    expect(
      validateLimitsWithinBounds({
        ...VALID_LIMITS,
        maxRunMoney: GLOBAL_LIMIT_BOUNDS.maxRunMoney,
      }),
    ).toEqual([]);
  });

  it("rejects malformed numeric values for every numeric field", () => {
    const cases: Array<[string, number]> = [
      ["wrong type", Number.NaN],
      ["NaN", Number.NaN],
      ["+Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
      ["fractional", 2.5],
      ["negative", -3],
      ["zero", 0],
      ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ];
    // Wrong runtime type is tested separately below with non-number values.
    const numericCases = cases.slice(1);
    for (const [category, value] of numericCases) {
      for (const field of NUMERIC_FIELDS) {
        const errors = validateLimitsWithinBounds(limitsWith(field, value));
        expect(errors, `${field}: ${category}`).toHaveLength(1);
        expect(errors[0], `${field}: ${category}`).toContain(field);
        expect(errors[0], `${field}: ${category} must not be an exceeds-bound message`).not.toMatch(
          /exceeds bound/,
        );
      }
    }
  });

  it("rejects wrong runtime types for every numeric field", () => {
    const wrongTypes = ["100", null, true, {}, []];
    for (const value of wrongTypes) {
      for (const field of NUMERIC_FIELDS) {
        const errors = validateLimitsWithinBounds({
          ...VALID_LIMITS,
          [field]: value as unknown as number,
        });
        expect(errors, `${field}: ${typeof value}`).toHaveLength(1);
        expect(errors[0], `${field}: ${typeof value}`).toContain("must be a number");
      }
    }
  });

  it("rejects values above each global bound", () => {
    const overBound: Array<[NumericField, number]> = [
      ["maxLoopIterations", GLOBAL_LIMIT_BOUNDS.maxLoopIterations + 1],
      ["maxUnits", GLOBAL_LIMIT_BOUNDS.maxUnits + 1],
      ["maxRetriesPerUnit", GLOBAL_LIMIT_BOUNDS.maxRetriesPerUnit + 1],
      ["maxRunTimeMs", GLOBAL_LIMIT_BOUNDS.maxRunTimeMs + 1],
    ];
    for (const [field, value] of overBound) {
      const errors = validateLimitsWithinBounds(limitsWith(field, value));
      expect(errors, field).toHaveLength(1);
      expect(errors[0], field).toMatch(/exceeds bound/);
    }
  });

  it("rejects a money cap that is not a valid money string", () => {
    for (const value of ["abc", "1.5.0", "1e5", " 100.00", "100,00", "$100.00", "+100.00"]) {
      const errors = validateLimitsWithinBounds({ ...VALID_LIMITS, maxRunMoney: value });
      expect(errors, value).toHaveLength(1);
      expect(errors[0], value).toContain("maxRunMoney");
    }
  });

  it("rejects a money cap of the wrong runtime type", () => {
    for (const value of [100, null, true]) {
      const errors = validateLimitsWithinBounds({
        ...VALID_LIMITS,
        maxRunMoney: value as unknown as string,
      });
      expect(errors, String(value)).toHaveLength(1);
      expect(errors[0], String(value)).toContain("maxRunMoney must be a string");
    }
  });

  it("rejects a negative money cap", () => {
    const errors = validateLimitsWithinBounds({ ...VALID_LIMITS, maxRunMoney: "-0.01" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("negative");
  });

  it("rejects a money cap above its bound by exact decimal comparison", () => {
    const errors = validateLimitsWithinBounds({ ...VALID_LIMITS, maxRunMoney: "100000.01" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("exceeds bound 100000.00");
  });

  it("accumulates errors across fields instead of throwing", () => {
    const errors = validateLimitsWithinBounds({
      maxLoopIterations: -1,
      maxUnits: 0,
      maxRetriesPerUnit: 1.5,
      maxRunTimeMs: Number.NaN,
    });
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).toContain("maxLoopIterations");
    expect(errors.join("\n")).toContain("maxUnits");
    expect(errors.join("\n")).toContain("maxRetriesPerUnit");
    expect(errors.join("\n")).toContain("maxRunTimeMs");
  });

  it("accumulates numeric and money errors together", () => {
    const errors = validateLimitsWithinBounds({
      ...VALID_LIMITS,
      maxRunTimeMs: -600_001,
      maxRunMoney: "-5.00",
    });
    expect(errors).toHaveLength(2);
    expect(errors.join("\n")).toContain("maxRunTimeMs");
    expect(errors.join("\n")).toContain("maxRunMoney");
  });

  it("never throws on hostile wrong-type values; it returns the accumulated errors", () => {
    const cyclic: Record<string, unknown> = { self: undefined };
    cyclic["self"] = cyclic;
    const hostile: Array<[string, unknown]> = [
      ["bigint", 9007199254740993n],
      ["huge bigint", 10n ** 1000n],
      ["cyclic object", cyclic],
      [
        "self-throwing object",
        {
          toJSON() {
            throw new Error("hostile toJSON");
          },
        },
      ],
    ];
    for (const [label, value] of hostile) {
      for (const field of ["maxRunTimeMs", "maxRunMoney"] as const) {
        const limits =
          field === "maxRunMoney"
            ? { ...VALID_LIMITS, maxRunMoney: value as unknown as string }
            : limitsWith("maxRunTimeMs", value as unknown as number);
        expect(() => validateLimitsWithinBounds(limits), `${label} on ${field}`).not.toThrow();
        const errors = validateLimitsWithinBounds(limits);
        expect(errors, `${label} on ${field}`).toHaveLength(1);
        expect(errors[0], `${label} on ${field}`).toContain(field);
      }
    }
  });

  it("describes proxies and exotic objects without executing traps", () => {
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile get trap");
        },
        getOwnPropertyDescriptor() {
          throw new Error("hostile descriptor trap");
        },
        ownKeys() {
          throw new Error("hostile ownKeys trap");
        },
      },
    );
    const limits = limitsWith("maxLoopIterations", throwingProxy as unknown as number);
    expect(() => validateLimitsWithinBounds(limits)).not.toThrow();
    const errors = validateLimitsWithinBounds(limits);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/must be a number/);
    // A money cap supplied as a proxy must also be described, not thrown.
    const money = validateLimitsWithinBounds({
      ...VALID_LIMITS,
      maxRunMoney: throwingProxy as unknown as string,
    });
    expect(money).toHaveLength(1);
    expect(money[0]).toContain("maxRunMoney must be a string");
  });

  it("executes zero traps on live hostile proxies", () => {
    const counts = { get: 0, ownKeys: 0, gopd: 0, has: 0 };
    const hostile = new Proxy(
      {},
      {
        get: () => {
          counts.get += 1;
          throw new Error("get");
        },
        has: () => {
          counts.has += 1;
          return true;
        },
        ownKeys: () => {
          counts.ownKeys += 1;
          throw new Error("ownKeys");
        },
        getOwnPropertyDescriptor: () => {
          counts.gopd += 1;
          throw new Error("gopd");
        },
      },
    );
    const errors = validateLimitsWithinBounds(
      limitsWith("maxLoopIterations", hostile as unknown as number),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/must be a number/);
    expect(counts).toEqual({ get: 0, ownKeys: 0, gopd: 0, has: 0 });
  });

  it("executes zero traps on revoked proxies", () => {
    const { proxy, revoke } = Proxy.revocable(
      {},
      {
        get() {
          throw new Error("get after revoke");
        },
        ownKeys() {
          throw new Error("ownKeys after revoke");
        },
      },
    );
    revoke();
    const errors = validateLimitsWithinBounds(limitsWith("maxUnits", proxy as unknown as number));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("must be a number");
    expect(errors[0]).toContain("(proxy)");
  });

  it("executes zero getters or toJSON on plain objects", () => {
    let getterRuns = 0;
    let toJSONRuns = 0;
    const value = {
      get poisoned() {
        getterRuns += 1;
        throw new Error("getter");
      },
      normal: 1,
      toJSON() {
        toJSONRuns += 1;
        throw new Error("toJSON");
      },
      [Symbol.toPrimitive]() {
        getterRuns += 1;
        throw new Error("toPrimitive");
      },
    };
    const errors = validateLimitsWithinBounds(
      limitsWith("maxRetriesPerUnit", value as unknown as number),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/must be a safe integer|must be a number/);
    expect(errors[0]).toContain("poisoned: (accessor)");
    expect(getterRuns).toBe(0);
    expect(toJSONRuns).toBe(0);
  });

  it("returns bounded descriptions for cyclic and self-referencing objects", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    cyclic["arr"] = [cyclic, cyclic];
    const errors = validateLimitsWithinBounds(
      limitsWith("maxRunTimeMs", cyclic as unknown as number),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("maxRunTimeMs must be a number");
    expect(errors[0]!.length).toBeLessThanOrEqual(300);
  });

  it("stays fast and bounded on huge values", () => {
    const started = Date.now();
    const hugeArray = new Array(1_000_000).fill(0);
    const hugeObject: Record<string, number> = {};
    for (let i = 0; i < 50_000; i += 1) hugeObject[`k${i}`] = i;
    const hugeString = "x".repeat(5_000_000);
    const cases: Array<unknown> = [hugeArray, hugeObject, hugeString, 10n ** 5000n];
    for (const value of cases) {
      const errors = validateLimitsWithinBounds(
        limitsWith("maxLoopIterations", value as unknown as number),
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("maxLoopIterations");
      expect(errors[0]!.length).toBeLessThanOrEqual(300);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
