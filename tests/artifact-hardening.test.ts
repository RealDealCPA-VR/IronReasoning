import { describe, expect, it } from "vitest";
import { validateArtifacts } from "../src/artifacts/semantic-validator.js";
import type { GraphBundle } from "../src/artifacts/semantic-validator.js";
import type {
  PersistedEvalCase,
  PersistedGraph,
  PersistedReasoningUnit,
} from "../src/domain/persisted.js";

function codes(issues: readonly { code: string; message: string }[]): string[] {
  return issues.map((i) => i.code);
}

const validUnit: PersistedReasoningUnit = {
  id: "u",
  version: "1.0.0",
  name: "u",
  kind: "deterministic",
  inputs: [{ name: "x", type: "string", required: true }],
  outputs: [],
  limits: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
};

const validGraph: PersistedGraph = {
  id: "g",
  version: "1.0.0",
  name: "g",
  units: [{ nodeId: "n", unitId: "u", unitVersion: "1.0.0" }],
  edges: [],
  limits: { maxTotalSteps: 1, maxTotalTokens: 1, maxWallClockMs: 1, maxEvidenceRefs: 1 },
};

describe("malformed artifacts return issues instead of throwing", () => {
  it("a non-object bundle", async () => {
    const issues = await validateArtifacts(null as unknown as GraphBundle);
    expect(codes(issues)).toEqual(["SCHEMA"]);
  });

  it("a non-object graph", async () => {
    const issues = await validateArtifacts({ graph: null, units: [] } as unknown as GraphBundle);
    expect(codes(issues)).toEqual(["SCHEMA"]);
  });

  it("non-array containers", async () => {
    const issues = await validateArtifacts({
      graph: {
        ...validGraph,
        units: "nope",
        edges: "nope",
        permissions: "local-read",
      } as unknown as PersistedGraph,
      units: "nope",
      evalCases: 7,
    } as unknown as GraphBundle);
    expect(codes(issues)).toContain("SCHEMA");
  });

  it("symbol values poison the bundle into a single SCHEMA refusal", async () => {
    const unit = {
      id: Symbol("s"),
      version: "1.0.0",
      name: "x",
      kind: "deterministic",
      inputs: [],
      outputs: [],
      limits: { maxSteps: 1, maxTokens: 1, timeoutMs: 1 },
    } as unknown as PersistedReasoningUnit;
    const graph = {
      id: "g",
      version: "1.0.0",
      name: "g",
      units: [{ nodeId: Symbol("n"), unitId: Symbol("u") }],
      edges: [{ from: Symbol("f"), to: "t", kind: "data" }],
      limits: { maxTotalSteps: 1, maxTotalTokens: 1, maxWallClockMs: 1, maxEvidenceRefs: 1 },
      evidence: [{ evidenceId: Symbol("e"), kind: "document", source: "s", contentHash: "h" }],
    } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [unit] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/non-canonical symbol value/);
  });

  it("bigint, undefined and non-finite number values are refused before any pass", async () => {
    for (const hostile of [BigInt(1), undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const unit = { ...validUnit, id: hostile } as unknown as PersistedReasoningUnit;
      const issues = await validateArtifacts({ graph: validGraph, units: [unit] });
      expect(codes(issues)).toEqual(["SCHEMA"]);
      expect(issues[0]!.message).toMatch(/non-canonical/);
    }
  });

  it("function values never pass through and never execute", async () => {
    let calls = 0;
    const evilFn = (): string => {
      calls++;
      return "9.9.9";
    };
    const unit = {
      ...validUnit,
      id: evilFn,
      inputs: [{ name: evilFn, type: "string", required: true }],
    } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({ graph: validGraph, units: [unit] });
    expect(calls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/function values are not allowed/);
  });

  it("proxies are refused without invoking any trap", async () => {
    let traps = 0;
    const counting = <T>(result: T): T => {
      traps++;
      return result;
    };
    const handler: ProxyHandler<Record<string, unknown>> = {
      get: (t, p) => counting(Reflect.get(t, p)),
      getPrototypeOf: (t) => counting(Reflect.getPrototypeOf(t)),
      getOwnPropertyDescriptor: (t, p) => counting(Reflect.getOwnPropertyDescriptor(t, p)),
      ownKeys: (t) => counting(Reflect.ownKeys(t)),
      has: (t, p) => counting(Reflect.has(t, p)),
    };
    const graphProxy = new Proxy({ ...validGraph }, handler) as unknown as PersistedGraph;
    const proxyIssues = await validateArtifacts({ graph: graphProxy, units: [validUnit] });
    expect(traps).toBe(0);
    expect(codes(proxyIssues)).toEqual(["SCHEMA"]);
    expect(proxyIssues[0]!.message).toMatch(/proxy objects are not allowed/);

    traps = 0;
    const nestedProxy = new Proxy({ name: "x", type: "string", required: true }, handler);
    const unit = {
      ...validUnit,
      inputs: [nestedProxy],
    } as unknown as PersistedReasoningUnit;
    const nestedIssues = await validateArtifacts({ graph: validGraph, units: [unit] });
    expect(traps).toBe(0);
    expect(codes(nestedIssues)).toEqual(["SCHEMA"]);
    expect(nestedIssues[0]!.message).toMatch(/proxy objects are not allowed/);
  });

  it("a throwing toString on an id is never invoked", async () => {
    let calls = 0;
    const evil = {
      toString(): string {
        calls++;
        throw new Error("toString ran");
      },
    };
    const unit = { ...validUnit, id: evil } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({ graph: validGraph, units: [unit] });
    expect(calls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/function values are not allowed/);
  });

  it("object ids are labeled by safe primitive inspection, not coercion", async () => {
    // A plain object id survives normalization (it is a canonical container)
    // but the diagnostic label comes from typeof inspection, never from
    // toString/template coercion.
    let protoToStringCalls = 0;
    const coerced = Object.create({
      toString(): string {
        protoToStringCalls++;
        return "i-am-a-string";
      },
    });
    const unit = { ...validUnit, id: coerced } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({ graph: validGraph, units: [unit] });
    expect(protoToStringCalls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/non-plain-object prototype/);
    expect(issues.some((i) => i.message.includes("[object Object]"))).toBe(false);

    const plainObjectId = { ...validUnit, id: { marker: 1 } } as unknown as PersistedReasoningUnit;
    const plainIssues = await validateArtifacts({
      graph: validGraph,
      units: [plainObjectId],
    });
    expect(codes(plainIssues)).toContain("SCHEMA");
    expect(plainIssues.some((i) => i.message.includes("id is not a string (object)"))).toBe(true);
    expect(plainIssues.some((i) => i.message.includes("[object Object]"))).toBe(false);
  });

  it("symbol ports in evidence bindings", async () => {
    const graph = {
      ...validGraph,
      units: [
        {
          nodeId: "n",
          unitId: "u",
          unitVersion: "1.0.0",
          evidenceBindings: [{ port: Symbol("p"), evidenceId: "missing" }],
        },
      ],
    } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [validUnit] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/non-canonical symbol value/);
  });

  it("strict hash verification failures become HASH issues, not throws", async () => {
    const unit = {
      ...validUnit,
      contentHash: "sha256:" + "a".repeat(64),
    } as unknown as PersistedReasoningUnit;
    const graph = {
      ...validGraph,
      contentHash: "sha256:" + "b".repeat(64),
    };
    const issues = await validateArtifacts({ graph, units: [unit] }, { strictContentHashes: true });
    expect(codes(issues)).toContain("HASH");
  });

  it("non-object entries in every collection are dropped with SCHEMA issues", async () => {
    const issues = await validateArtifacts({
      graph: {
        ...validGraph,
        units: [null, 5, "n", { nodeId: "n", unitId: "u", unitVersion: "1.0.0" }],
        edges: [null, 7],
        evidence: [42, "x"],
      } as unknown as PersistedGraph,
      units: [null, 3],
      evalCases: [null, "case"],
    } as unknown as GraphBundle);
    expect(codes(issues)).toContain("SCHEMA");
    for (const label of [
      "graph units contains a non-object entry",
      "graph edges contains a non-object entry",
      "graph evidence contains a non-object entry",
      "bundle units contains a non-object entry",
      "bundle evalCases contains a non-object entry",
    ]) {
      expect(issues.some((i) => i.message === label)).toBe(true);
    }
  });

  it("malformed requiredCapabilities produce CAPABILITY issues, not throws", async () => {
    const notArray = {
      ...validUnit,
      id: "u1",
      requiredCapabilities: "capability:money",
    } as unknown as PersistedReasoningUnit;
    const nonString = {
      ...validUnit,
      id: "u2",
      requiredCapabilities: [42, null],
    } as unknown as PersistedReasoningUnit;
    const unknown = {
      ...validUnit,
      id: "u3",
      requiredCapabilities: ["capability:teleport"],
    };
    const ungranted = { ...validUnit, id: "u4", requiredCapabilities: ["capability:money"] };
    const issues = await validateArtifacts({
      graph: validGraph,
      units: [notArray, nonString, unknown, ungranted],
    });
    expect(issues.some((i) => i.code === "CAPABILITY" && /not an array/.test(i.message))).toBe(
      true,
    );
    expect(
      issues.some((i) => i.code === "CAPABILITY" && /non-string capability/.test(i.message)),
    ).toBe(true);
    expect(
      issues.some((i) => i.code === "CAPABILITY" && /unknown capability/.test(i.message)),
    ).toBe(true);
    expect(
      issues.some(
        (i) => i.code === "CAPABILITY" && /not granted by graph permissions/.test(i.message),
      ),
    ).toBe(true);
  });

  it("malformed eval checks produce EVAL issues, not throws", async () => {
    const issues = await validateArtifacts({
      graph: validGraph,
      units: [validUnit],
      evalCases: [
        {
          id: "c1",
          name: "c1",
          input: { ports: {} },
          expected: { checks: "not-an-array" },
        } as unknown as PersistedEvalCase,
        {
          id: "c2",
          name: "c2",
          input: { ports: {} },
          expected: { checks: [null, 7, "nope"] },
        } as unknown as PersistedEvalCase,
        {
          id: "c3",
          name: "c3",
          input: { ports: {} },
          expected: { checks: [{ op: "bogus-op", port: "x" }] },
        } as unknown as PersistedEvalCase,
        {
          id: "c4",
          name: "c4",
          input: { ports: {} },
          expected: { checks: [{ op: "equals" }] },
        } as unknown as PersistedEvalCase,
      ],
    });
    expect(
      issues.some((i) => i.code === "EVAL" && /expected.checks is not an array/.test(i.message)),
    ).toBe(true);
    const evalIssues = issues.filter((i) => i.code === "EVAL" && !/not an array/.test(i.message));
    expect(evalIssues.length).toBeGreaterThanOrEqual(4);
    for (const i of evalIssues) expect(i.message).toMatch(/^eval case c[234]:/);
  });
});

describe("hostile descriptor-bearing artifacts are refused without executing accessors", () => {
  it("an accessor on a unit is reported as SCHEMA and never executed", async () => {
    let calls = 0;
    const unit = { ...validUnit } as Record<string, unknown>;
    Object.defineProperty(unit, "version", {
      get: () => {
        calls++;
        return "9.9.9";
      },
      enumerable: true,
      configurable: true,
    });
    const issues = await validateArtifacts({
      graph: validGraph,
      units: [unit as unknown as PersistedReasoningUnit],
    });
    expect(calls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
  });

  it("an accessor contentHash on the graph never reaches hash verification", async () => {
    let calls = 0;
    const hash = "sha256:" + "b".repeat(64);
    const graph = { ...validGraph, contentHash: hash } as Record<string, unknown>;
    Object.defineProperty(graph, "contentHash", {
      get: () => {
        calls++;
        return hash;
      },
      enumerable: true,
      configurable: true,
    });
    const issues = await validateArtifacts(
      { graph: graph as unknown as PersistedGraph, units: [validUnit] },
      { strictContentHashes: true },
    );
    expect(calls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(codes(issues)).not.toContain("HASH");
  });

  it("an accessor nested inside a unit input is refused without execution", async () => {
    let calls = 0;
    const input: Record<string, unknown> = { name: "x", type: "string", required: true };
    Object.defineProperty(input, "port", {
      get: () => {
        calls++;
        return "x";
      },
      enumerable: true,
      configurable: true,
    });
    const unit = { ...validUnit, inputs: [input] } as unknown as PersistedReasoningUnit;
    const issues = await validateArtifacts({ graph: validGraph, units: [unit] });
    expect(calls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
  });

  it("hidden fields, symbol keys, sparse lists and bad prototypes are SCHEMA issues", async () => {
    const hidden = { ...validGraph } as Record<string, unknown>;
    Object.defineProperty(hidden, "source", {
      value: "backfill",
      enumerable: false,
      configurable: true,
    });
    const issues: Array<{ code: string; message: string }> = [];
    issues.push(
      ...(await validateArtifacts({
        graph: hidden as unknown as PersistedGraph,
        units: [],
      })),
    );
    expect(codes(issues)).toContain("SCHEMA");
    expect(issues[0]!.message).toMatch(/non-enumerable/);

    const symboled = { ...validGraph } as Record<PropertyKey, unknown>;
    symboled[Symbol("k")] = 1;
    const symboledIssues = await validateArtifacts({
      graph: symboled as unknown as PersistedGraph,
      units: [],
    });
    expect(symboledIssues[0]!.message).toMatch(/symbol-keyed/);

    const sparse: PersistedReasoningUnit[] = new Array(2);
    sparse[0] = validUnit;
    const sparseIssues = await validateArtifacts({ graph: validGraph, units: sparse });
    expect(sparseIssues[0]!.message).toMatch(/sparse array hole/);

    const protoHostile = Object.assign(Object.create({ evil: true }), validUnit);
    const protoIssues = await validateArtifacts({
      graph: validGraph,
      units: [protoHostile as unknown as PersistedReasoningUnit],
    });
    expect(protoIssues[0]!.message).toMatch(/non-plain-object/);
  });

  it("an own __proto__ key stays an ordinary data property and never mutates the normalized prototype", async () => {
    // If the normalizer built its copy with plain assignment, this key would
    // set the copy's prototype instead of becoming an own property; the copy
    // would then inherit unitVersion "9.9.9" and surface a UNIT_RESOLUTION
    // mismatch. With the fix the copy is null-prototype with an explicitly
    // defined own "__proto__" data property: schema refuses the extra key
    // and no version lookup ever consults the hostile object.
    let protoReads = 0;
    const hostileProto = {
      get unitVersion(): string {
        protoReads++;
        return "9.9.9";
      },
    };
    const node: Record<string, unknown> = { nodeId: "n", unitId: "u", unitVersion: "1.0.0" };
    Object.defineProperty(node, "__proto__", {
      value: hostileProto,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const graph = { ...validGraph, units: [node] } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [validUnit] });
    expect(protoReads).toBe(0);
    expect(() => codes(issues)).not.toThrow(); // report-never-throw
    expect(codes(issues)).toContain("SCHEMA");
    expect(codes(issues)).not.toContain("UNIT_RESOLUTION");
  });

  it("inherited graph fields never enter schema or semantic checks", async () => {
    let getterCalls = 0;
    const inherited = Object.create(
      {
        get unitVersion(): string {
          getterCalls++;
          return "9.9.9";
        },
        get unitId(): string {
          getterCalls++;
          return "u";
        },
      },
      {
        nodeId: { value: "n", enumerable: true, writable: true, configurable: true },
      },
    );
    const graph = {
      ...validGraph,
      units: [inherited],
    } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [validUnit] });
    expect(getterCalls).toBe(0);
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/non-plain-object prototype/);
  });

  it("non-enumerable, accessor and symbol-keyed array indices are refused without reading them", async () => {
    let calls = 0;
    const getter = (): string => {
      calls++;
      return "9.9.9";
    };

    const hidden: PersistedReasoningUnit[] = [validUnit];
    Object.defineProperty(hidden, "0", {
      value: validUnit,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    const hiddenIssues = await validateArtifacts({ graph: validGraph, units: hidden });
    expect(hiddenIssues[0]!.message).toMatch(/hidden \(non-enumerable\) array index/);
    expect(codes(hiddenIssues)).toEqual(["SCHEMA"]);

    const accessor: PersistedReasoningUnit[] = new Array(1);
    Object.defineProperty(accessor, "0", {
      get: getter,
      enumerable: true,
      configurable: true,
    });
    const accessorIssues = await validateArtifacts({ graph: validGraph, units: accessor });
    expect(calls).toBe(0);
    expect(accessorIssues[0]!.message).toMatch(/accessor property/);
    expect(codes(accessorIssues)).toEqual(["SCHEMA"]);

    const symboled: PersistedReasoningUnit[] = [validUnit];
    (symboled as unknown as Record<PropertyKey, unknown>)[Symbol("k")] = validUnit;
    const symbolIssues = await validateArtifacts({ graph: validGraph, units: symboled });
    expect(symbolIssues[0]!.message).toMatch(/symbol-keyed/);
  });
});
