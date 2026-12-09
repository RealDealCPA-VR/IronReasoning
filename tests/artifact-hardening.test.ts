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
  schemaVersion: "1.0.0",
  provenance: { origin: "authored", recordedAt: "2026-12-06T00:00:00Z" },
  owner: { name: "t" },
  scope: "portable",
  dependencies: [],
  assumptions: ["test fixture"],
  evidenceFreshness: { maxAgeSeconds: 0, onStale: "block" },
  uncertaintyPolicy: { mode: "deterministic-exact", minConfidence: 1 },
  allowedTools: [],
  sideEffects: { classification: "none", approvalRequired: false },
  testReferences: [{ id: "t", kind: "fixture" }],
  lifecycle: {
    state: "draft",
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  performance: [],
  contentHash: "sha256:" + "0".repeat(64),
} as PersistedReasoningUnit;

const validGraph: PersistedGraph = {
  id: "g",
  version: "1.0.0",
  name: "g",
  units: [{ nodeId: "n", unitId: "u", unitVersion: "1.0.0" }],
  edges: [],
  limits: { maxTotalSteps: 1, maxTotalTokens: 1, maxWallClockMs: 1, maxEvidenceRefs: 1 },
  goal: "test",
  globalInvariants: ["test"],
  requiredDeliverables: [{ name: "x" }],
  acceptanceTests: [{ id: "t", kind: "fixture" }],
  authorizationBoundaries: {
    client: { scope: "client-agnostic" },
    folder: { scope: "workspace" },
    network: "local-only",
  },
  permissions: [],
  verification: { required: true },
  lifecycle: {
    state: "draft",
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
  },
  contentHash: "sha256:" + "1".repeat(64),
} as PersistedGraph;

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

describe("descriptor-safety normalization budgets", () => {
  function deepChain(depth: number): Record<string, unknown> {
    let node: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < depth; i++) node = { next: node };
    return node;
  }

  it("hostile nesting deeper than the depth bound is a SCHEMA issue, not a RangeError", async () => {
    const graph = {
      ...validGraph,
      hostile: deepChain(500),
    } as unknown as PersistedGraph;
    await expect(validateArtifacts({ graph, units: [] })).resolves.toEqual([
      {
        code: "SCHEMA",
        message: expect.stringMatching(/maximum nesting depth \(64\) exceeded/),
      },
    ]);
  });

  it("more containers than the container budget is a SCHEMA issue, not a hang", async () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 12_000; i++) many[`p${i}`] = [];
    const graph = { ...validGraph, hostile: many } as unknown as PersistedGraph;
    await expect(validateArtifacts({ graph, units: [] })).resolves.toEqual([
      {
        code: "SCHEMA",
        message: expect.stringMatching(/normalization container budget \(10000\) exceeded/),
      },
    ]);
  });

  it("more elements than the value budget is a SCHEMA issue, not a hang", async () => {
    const graph = {
      ...validGraph,
      hostile: Array.from({ length: 60_000 }, (_, i) => i),
    } as unknown as PersistedGraph;
    await expect(validateArtifacts({ graph, units: [] })).resolves.toEqual([
      {
        code: "SCHEMA",
        message: expect.stringMatching(
          /array length descriptor is unsupported or exceeds the value budget \(50000\)/,
        ),
      },
    ]);
  });

  it("a million-length dense array is refused at the length preflight, never by iterating", async () => {
    const bomb: unknown[] = new Array(1_000_000_000);
    const graph = { ...validGraph, hostile: bomb } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(
      /array length descriptor is unsupported or exceeds the value budget \(50000\)/,
    );
  });

  it("a million-length sparse array is refused at the length preflight", async () => {
    const bomb: unknown[] = new Array(1_000_000);
    bomb[0] = 1;
    const graph = { ...validGraph, hostile: bomb } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(
      /array length descriptor is unsupported or exceeds the value budget \(50000\)/,
    );
  });

  it("an oversized plain object is refused via the serialized-size cap, not by materializing", async () => {
    const big: Record<string, unknown> = {};
    // 2,000 keys x 600-char strings = ~1.2 MB of payload, over the byte cap.
    for (let i = 0; i < 2_000; i++) big[`k${i}`] = "x".repeat(600);
    const graph = { ...validGraph, hostile: big } as unknown as PersistedGraph;
    const issues = await validateArtifacts({ graph, units: [] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(
      /normalization serialized-size budget \(1000000\) exceeded|normalization value budget \(50000\) exceeded/,
    );
  });

  it("normal fixtures keep validating past the budget headroom", async () => {
    const issues = await validateArtifacts({ graph: validGraph, units: [validUnit] });
    expect(issues.some((i) => /budget|nesting depth/.test(i.message))).toBe(false);
  });
});

describe("normalization byte budget counts exact UTF-8 JSON bytes", () => {
  const withHostile = (hostile: unknown): PersistedGraph =>
    ({ ...validGraph, hostile }) as unknown as PersistedGraph;

  it("counts multibyte Unicode by UTF-8 bytes, not JS string length", async () => {
    // Same JS length (20 chars) per element; ASCII stays under the 1MB cap,
    // emoji (4 bytes/char) must exceed it if counting is byte-exact.
    const ascii = Array.from({ length: 20_000 }, () => "x".repeat(20));
    const asciiIssues = await validateArtifacts({
      graph: withHostile(ascii),
      units: [],
    });
    expect(asciiIssues.some((i) => /serialized-size budget/.test(i.message))).toBe(false);

    const emoji = Array.from({ length: 20_000 }, () => "😀".repeat(20));
    const emojiIssues = await validateArtifacts({
      graph: withHostile(emoji),
      units: [],
    });
    expect(codes(emojiIssues)).toEqual(["SCHEMA"]);
    expect(emojiIssues[0]!.message).toMatch(
      /normalization serialized-size budget \(1000000\) exceeded/,
    );
  });

  it("counts escaped property names and string values exactly", async () => {
    // Same JS length (30 chars) per key; plain keys stay under the cap,
    // newline-heavy keys (each \n escapes to 2 bytes) must exceed it.
    const plain = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => [`a${i}`.padEnd(30, "a"), ""]),
    );
    const plainIssues = await validateArtifacts({
      graph: withHostile(plain),
      units: [],
    });
    expect(plainIssues.some((i) => /serialized-size budget/.test(i.message))).toBe(false);

    const escaped = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => ["\n".repeat(30) + i, ""]),
    );
    const escapedIssues = await validateArtifacts({
      graph: withHostile(escaped),
      units: [],
    });
    expect(codes(escapedIssues)).toEqual(["SCHEMA"]);
    expect(escapedIssues[0]!.message).toMatch(
      /normalization serialized-size budget \(1000000\) exceeded/,
    );

    // Same JS length (25 chars) per element; backslash-free strings stay
    // under the cap, backslash-heavy strings (each \ escapes to 2 bytes)
    // must exceed it.
    const plainValues = Array.from({ length: 20_000 }, () => "x".repeat(25));
    const plainValueIssues = await validateArtifacts({
      graph: withHostile(plainValues),
      units: [],
    });
    expect(plainValueIssues.some((i) => /serialized-size budget/.test(i.message))).toBe(false);

    const escapedValues = Array.from({ length: 20_000 }, () => "\\".repeat(25));
    const escapedValueIssues = await validateArtifacts({
      graph: withHostile(escapedValues),
      units: [],
    });
    expect(codes(escapedValueIssues)).toEqual(["SCHEMA"]);
    expect(escapedValueIssues[0]!.message).toMatch(
      /normalization serialized-size budget \(1000000\) exceeded/,
    );
  });

  it("counts null, boolean and number serializations in collections", async () => {
    // nulls and booleans serialize to 4/5 bytes: exactly 50,000 of them
    // (the value-budget ceiling) stay well under the byte cap.
    for (const element of [null, true, false]) {
      const issues = await validateArtifacts({
        graph: withHostile(Array.from({ length: 50_000 }, () => element)),
        units: [],
      });
      expect(issues.some((i) => /serialized-size budget/.test(i.message))).toBe(false);
    }

    // 50,000 thirty-digit integers serialize to 31 bytes each via String():
    // ~1.55MB, over the byte cap while still inside the value budget.
    // Built from a string to dodge no-loss-of-precision; String() of the
    // resulting double is still 20+ chars, over the cap at 50,000 copies.
    const bigNumber = Number("12345678901234567890123456789");
    const bigNumbers = Array.from({ length: 50_000 }, () => bigNumber);
    const issues = await validateArtifacts({ graph: withHostile(bigNumbers), units: [] });
    expect(codes(issues)).toEqual(["SCHEMA"]);
    expect(issues[0]!.message).toMatch(/normalization serialized-size budget \(1000000\) exceeded/);
  });
});
