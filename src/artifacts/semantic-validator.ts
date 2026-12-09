/**
 * Semantic artifact validator.
 *
 * Validates persisted graph bundles (a graph JSON plus its reasoning-unit
 * JSON files) beyond schema level:
 *
 *   UNIT_RESOLUTION  node ids unique; unit files resolve; exact unit
 *                    versions; bounded-loop flags agree with unit kinds
 *   PORT             edge endpoints exist; named ports exist; port types
 *                    equal on data/evidence edges (loop element feeds are
 *                    exempt: an array output feeding one object element)
 *   COVERAGE         every required input is covered port-specifically: a
 *                    data edge naming that port, a static binding, an
 *                    evidence binding, an evidence edge naming that port
 *                    (an UNNAMED evidence edge covers a node's sole
 *                    evidence-typed port only), or a loop element feed into
 *                    a body's sole object-typed port. There is NO
 *                    scheduler-derived exemption: loop execution is not
 *                    implemented, so an exit condition's inputs are covered
 *                    like any other node's (the shipped examples declare
 *                    none).
 *   CAPABILITY       required capabilities are known names and covered by
 *                    the graph's permission grants
 *   PERMISSION       each unit's allowedTools reconcile with the graph's
 *                    permission grants over the closed vocabulary: every
 *                    declared tool maps to a required graph permission, an
 *                    undeclared/unsupported tool fails closed, and a
 *                    model-call unit must declare a model-execution tool
 *   LOOP             bounded loops declare 1..maxLoopIterations, have a
 *                    control edge to a boolean-"continue" exit node, a
 *                    control feedback edge, and at least one body feed
 *   HASH             sha256:<64 hex> content hashes; with
 *                    `strictContentHashes`, also verified against content
 *   EVIDENCE_FIXTURE with `baseDir` set (loadGraphDirectory does), an
 *                    evidence entry whose `source` is a bundle-relative path
 *                    must name an existing fixture file under that directory
 *                    whose sha256 matches the entry's contentHash
 *   COMPILE          compatibility with the current compiler where the
 *                    shapes are representable (see persist-adapter.ts)
 *   EVAL             eval-case fixtures validate and use expressible ops
 *
 * Failure is reported, not thrown: every issue is returned with a code so a
 * reviewer sees all violations of an artifact at once.
 */

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import { createSchemaValidator } from "../schema/loader.js";
import type { SchemaName } from "../schema/loader.js";
import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
import { CAPABILITY_NAMES, isCapabilityName } from "../domain/capability.js";
import { isModelTool, requiredPermissionForTool } from "../domain/permissions.js";
import {
  persistedEvalCheckToMetric,
  persistedGraphToCompileInput,
} from "../domain/persist-adapter.js";
import type {
  PersistedEvalCase,
  PersistedEvalCheck,
  PersistedGraph,
  PersistedGraphEdge,
  PersistedGraphNode,
  PersistedReasoningUnit,
} from "../domain/persisted.js";
import { compileGraph, CompileError } from "../compiler/compile.js";
import { verifyArtifactContentHash } from "./hashes.js";
import type { ContentHashVerification } from "./hashes.js";

export interface GraphBundle {
  readonly graph: PersistedGraph;
  readonly units: readonly PersistedReasoningUnit[];
  readonly evalCases?: readonly PersistedEvalCase[];
  /** Directory the bundle was loaded from; enables the EVIDENCE_FIXTURE pass. */
  readonly baseDir?: string;
}

export interface SemanticIssue {
  readonly code: string;
  readonly message: string;
}

export interface SemanticValidationOptions {
  /** Verify contentHash values against canonical content, not just format. */
  readonly strictContentHashes?: boolean;
}

const SHA256_HASH = /^sha256:[0-9a-f]{64}$/;

/** Sentinel returned when a value fails descriptor-safety normalization. */
const DESCRIPTOR_UNSAFE: unique symbol = Symbol("descriptor-unsafe");

const MAX_NORMALIZE_DEPTH = 64;
const MAX_NORMALIZE_CONTAINERS = 10_000;
const MAX_NORMALIZE_VALUES = 50_000;
/**
 * Enforceable serialized-size cap: the exact UTF-8 byte length of the
 * canonical JSON serialization of the normalized copy. Counted incrementally
 * as the descriptor-safe copy is built (escaped property names and strings
 * via JSON.stringify's escape rules, punctuation, null, booleans and finite
 * number serialization via String()), checked immediately after every
 * addition. Objects are bounded by this cap and the per-name value budget
 * during enumeration, not by a strict preflight.
 */
const MAX_NORMALIZE_BYTES = 1_000_000;

/** Mutable budget counters shared across one normalization call. */
interface NormalizeBudget {
  containers: number;
  values: number;
  bytes: number;
}

function isPlainContainerProto(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === Array.prototype || proto === null;
}

/**
 * Type/path label built ONLY from safe primitive inspection. Never coerces
 * an untrusted object: no String(), no template/object coercion, no
 * toString/valueOf/Symbol.toPrimitive lookup. Strings and canonical
 * numbers/booleans render exactly as before; anything else is labeled by
 * its structural type.
 */
/** Exact UTF-8 bytes of a canonical JSON string literal (escaping applied). */
function jsonStringBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Exact UTF-8 bytes of a finite number's canonical serialization. */
function numberBytes(value: number): number {
  return Buffer.byteLength(String(value), "utf8");
}

/** Exact UTF-8 bytes of a boolean's canonical serialization. */
function booleanBytes(value: boolean): number {
  return value ? 4 : 5;
}

/** Exact UTF-8 bytes of the canonical serialization of null. */
function nullBytes(): number {
  return 4;
}

function safeLabel(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return typeof value;
}

/**
 * Trust boundary for hostile bundles: returns a deep plain copy built ONLY
 * from own enumerable data descriptors, so a hostile accessor is never read
 * and its getter never executes. Accessor properties, symbol keys, hidden
 * (non-enumerable) fields, sparse array holes, non-index own array
 * properties, cyclic references and non-plain prototypes poison the whole
 * bundle: the first violation is reported as a SCHEMA issue and the sentinel
 * is returned, so the caller refuses the bundle instead of validating
 * attacker-shaped data. Functions, proxies and every non-canonical value
 * type (undefined, symbol, bigint, non-finite numbers) are rejected here
 * too, BEFORE any schema or semantic pass sees them; only canonical JSON
 * primitives (string, finite number, boolean, null) pass through.
 */
function descriptorSafeNormalize(
  value: unknown,
  label: string,
  issues: SemanticIssue[],
  path = "$",
  ancestors: Set<object> = new Set(),
  budget: NormalizeBudget = {
    containers: MAX_NORMALIZE_CONTAINERS,
    values: MAX_NORMALIZE_VALUES,
    bytes: 0,
  },
): unknown {
  if (value === null) {
    budget.bytes += nullBytes();
    if (budget.bytes > MAX_NORMALIZE_BYTES) {
      issues.push({
        code: "SCHEMA",
        message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
      });
      return DESCRIPTOR_UNSAFE;
    }
    return null;
  }
  if (typeof value === "function") {
    issues.push({
      code: "SCHEMA",
      message: `${label}: ${path}: function values are not allowed`,
    });
    return DESCRIPTOR_UNSAFE;
  }
  if (typeof value !== "object") {
    // Canonical JSON primitives only. Every other value type (undefined,
    // symbol, bigint, NaN, +/-Infinity) poisons the bundle.
    if (typeof value === "string") {
      // Exact bytes of the canonical JSON string literal: JSON.stringify is
      // scalar escaping only (no property access), so this is safe here.
      budget.bytes += jsonStringBytes(value);
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      return value;
    }
    if (typeof value === "boolean") {
      budget.bytes += booleanBytes(value);
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      // Exact bytes of the canonical JSON number serialization.
      budget.bytes += numberBytes(value);
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      return value;
    }
    issues.push({
      code: "SCHEMA",
      message: `${label}: ${path}: non-canonical ${typeof value} value is not allowed`,
    });
    return DESCRIPTOR_UNSAFE;
  }
  const v = value as object;
  // isProxy is a non-executing internal-slot check and MUST precede any
  // reflective call: a proxy's traps would otherwise run attacker code.
  if (isProxy(v)) {
    issues.push({ code: "SCHEMA", message: `${label}: ${path}: proxy objects are not allowed` });
    return DESCRIPTOR_UNSAFE;
  }
  if (!isPlainContainerProto(v)) {
    issues.push({
      code: "SCHEMA",
      message: `${label}: ${path}: non-plain-object prototype is not allowed`,
    });
    return DESCRIPTOR_UNSAFE;
  }
  if (ancestors.has(v)) {
    issues.push({ code: "SCHEMA", message: `${label}: ${path}: cyclic reference` });
    return DESCRIPTOR_UNSAFE;
  }
  if (ancestors.size >= MAX_NORMALIZE_DEPTH) {
    issues.push({
      code: "SCHEMA",
      message: `${label}: ${path}: maximum nesting depth (${MAX_NORMALIZE_DEPTH}) exceeded`,
    });
    return DESCRIPTOR_UNSAFE;
  }
  if (budget.containers <= 0) {
    issues.push({
      code: "SCHEMA",
      message: `${label}: ${path}: normalization container budget (${MAX_NORMALIZE_CONTAINERS}) exceeded`,
    });
    return DESCRIPTOR_UNSAFE;
  }
  budget.containers--;
  if (Object.getOwnPropertySymbols(v).length > 0) {
    issues.push({ code: "SCHEMA", message: `${label}: ${path}: symbol-keyed property` });
    return DESCRIPTOR_UNSAFE;
  }
  ancestors.add(v);
  try {
    if (Array.isArray(v)) {
      // Preflight the own length descriptor BEFORE enumerating keys: reject
      // any array whose length exceeds the value budget so a million-length
      // dense or sparse array is refused without materializing or looping it.
      const lengthDesc = Object.getOwnPropertyDescriptor(v, "length");
      const lengthValue = lengthDesc?.value as unknown;
      if (
        lengthDesc === undefined ||
        typeof lengthValue !== "number" ||
        !Number.isInteger(lengthValue) ||
        lengthValue < 0 ||
        lengthValue > MAX_NORMALIZE_VALUES
      ) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: array length descriptor is unsupported or exceeds the value budget (${MAX_NORMALIZE_VALUES})`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      for (const name of Object.getOwnPropertyNames(v)) {
        if (budget.values <= 0) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}: normalization value budget (${MAX_NORMALIZE_VALUES}) exceeded`,
          });
          return DESCRIPTOR_UNSAFE;
        }
        if (name === "length") continue;
        if (!/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= v.length) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}: unsupported own property "${name}" on array`,
          });
          return DESCRIPTOR_UNSAFE;
        }
      }
      // Exact canonical-JSON byte accounting: brackets and punctuation are
      // counted here, element bytes are counted inside the recursive calls.
      budget.bytes += 1; // "["
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      const out: unknown[] = [];
      let first = true;
      for (let i = 0; i < v.length; i++) {
        // The budget check comes FIRST: an attacker-chosen length with no
        // own indices (a sparse bomb) must exit here after at most
        // MAX_NORMALIZE_VALUES iterations, never loop to v.length.
        if (budget.values <= 0) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}: normalization value budget (${MAX_NORMALIZE_VALUES}) exceeded`,
          });
          return DESCRIPTOR_UNSAFE;
        }
        budget.values--;
        if (!first) {
          budget.bytes += 1; // ","
          if (budget.bytes > MAX_NORMALIZE_BYTES) {
            issues.push({
              code: "SCHEMA",
              message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
            });
            return DESCRIPTOR_UNSAFE;
          }
        }
        // hasOwnProperty, not `in`: an inherited index property must not
        // mask a sparse hole or let its getter execute on a read.
        if (!Object.prototype.hasOwnProperty.call(v, i)) {
          issues.push({ code: "SCHEMA", message: `${label}: ${path}[${i}]: sparse array hole` });
          return DESCRIPTOR_UNSAFE;
        }
        const d = Object.getOwnPropertyDescriptor(v, i)!;
        if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
          issues.push({ code: "SCHEMA", message: `${label}: ${path}[${i}]: accessor property` });
          return DESCRIPTOR_UNSAFE;
        }
        if (!d.enumerable) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}[${i}]: hidden (non-enumerable) array index`,
          });
          return DESCRIPTOR_UNSAFE;
        }
        const child = descriptorSafeNormalize(
          d.value,
          label,
          issues,
          `${path}[${i}]`,
          ancestors,
          budget,
        );
        if (child === DESCRIPTOR_UNSAFE) return DESCRIPTOR_UNSAFE;
        out.push(child);
        first = false;
      }
      budget.bytes += 1; // "]"
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      return out;
    }
    // Null-prototype target with explicitly defined own data properties:
    // an own "__proto__" key on the hostile object stays an ordinary data
    // property on the copy (it can never mutate the copy's prototype) and
    // inherited fields from the source can never be consulted because only
    // own descriptors are read.
    // Exact canonical-JSON byte accounting: object punctuation is counted
    // here; property-name bytes and value bytes are counted per property
    // (names via jsonStringBytes, values inside the recursive calls).
    budget.bytes += 1; // "{"
    if (budget.bytes > MAX_NORMALIZE_BYTES) {
      issues.push({
        code: "SCHEMA",
        message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
      });
      return DESCRIPTOR_UNSAFE;
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let first = true;
    for (const name of Object.getOwnPropertyNames(v)) {
      if (budget.values <= 0) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization value budget (${MAX_NORMALIZE_VALUES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      budget.values--;
      // Exact bytes of the escaped property name, the ":" separator and
      // the preceding ",".
      budget.bytes += jsonStringBytes(name);
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      if (!first) {
        budget.bytes += 1; // ","
        if (budget.bytes > MAX_NORMALIZE_BYTES) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
          });
          return DESCRIPTOR_UNSAFE;
        }
      }
      budget.bytes += 1; // ":"
      if (budget.bytes > MAX_NORMALIZE_BYTES) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      const d = Object.getOwnPropertyDescriptor(v, name)!;
      if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
        issues.push({ code: "SCHEMA", message: `${label}: ${path}.${name}: accessor property` });
        return DESCRIPTOR_UNSAFE;
      }
      if (!d.enumerable) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: ${path}.${name}: hidden (non-enumerable) property`,
        });
        return DESCRIPTOR_UNSAFE;
      }
      const child = descriptorSafeNormalize(
        d.value,
        label,
        issues,
        `${path}.${name}`,
        ancestors,
        budget,
      );
      if (child === DESCRIPTOR_UNSAFE) return DESCRIPTOR_UNSAFE;
      Object.defineProperty(out, name, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      first = false;
    }
    budget.bytes += 1; // "}"
    if (budget.bytes > MAX_NORMALIZE_BYTES) {
      issues.push({
        code: "SCHEMA",
        message: `${label}: ${path}: normalization serialized-size budget (${MAX_NORMALIZE_BYTES}) exceeded`,
      });
      return DESCRIPTOR_UNSAFE;
    }
    return out;
  } finally {
    ancestors.delete(v);
  }
}

/** Loads a library directory: graph.json, unit-*.json, eval-case-*.json. */
export function loadGraphDirectory(dir: string): GraphBundle {
  const graph = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8")) as PersistedGraph;
  const units: PersistedReasoningUnit[] = [];
  const evalCases: PersistedEvalCase[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (f.startsWith("unit-")) {
      units.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as PersistedReasoningUnit);
    } else if (f.startsWith("eval-case-")) {
      evalCases.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as PersistedEvalCase);
    }
  }
  const bundle: GraphBundle = evalCases.length > 0 ? { graph, units, evalCases } : { graph, units };
  return { ...bundle, baseDir: dir };
}

/** RFC 3986 scheme: one letter, then letters/digits/./+/-, then ":". */
const EVIDENCE_SOURCE_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

type EvidenceSourceClass = "file" | "non-file" | "unsafe-path";

/**
 * Classifies an evidence `source` (reviewer finding 6). "non-file" sources
 * — URIs with a scheme (https://...), URNs (urn:...) and registry keys
 * (registry:..., acme:ledger:2026) — are valid evidence sources and are
 * never read from disk. "unsafe-path" sources are path-like but not safe
 * bundle-relative references (backslashes, absolute paths, ".." segments).
 * Everything else is a bundle-relative fixture file reference, which the
 * shipped-fixture pass verifies on disk.
 */
function classifyEvidenceSource(source: string): EvidenceSourceClass {
  if (source.includes("\\")) return "unsafe-path";
  // Windows drive-absolute paths, either slash style (reviewer finding 3):
  // "C:/outside/file.json" must not slip through the forward-slash checks
  // as a relative file reference just because it has no backslash.
  if (/^[a-zA-Z]:[\\/]/.test(source)) return "unsafe-path";
  if (EVIDENCE_SOURCE_SCHEME.test(source)) return "non-file";
  if (source.startsWith("/") || source.split("/").includes("..")) return "unsafe-path";
  return "file";
}

export async function validateArtifacts(
  bundle: GraphBundle,
  options: SemanticValidationOptions = {},
): Promise<readonly SemanticIssue[]> {
  const issues: SemanticIssue[] = [];
  if (bundle === null || typeof bundle !== "object") {
    return [{ code: "SCHEMA", message: "bundle is not an object" }];
  }
  // Normalize the whole bundle through the descriptor-safe boundary BEFORE
  // any destructuring, direct property read or contentHash verification.
  // Hostile accessors never execute: they are reported as SCHEMA issues and
  // the bundle is refused.
  const normalizedBundle = descriptorSafeNormalize(bundle, "bundle", issues);
  if (normalizedBundle === DESCRIPTOR_UNSAFE) return issues;
  const bundleRecord = normalizedBundle as Record<string, unknown>;
  const units = bundleRecord["units"];
  const evalCases = bundleRecord["evalCases"];
  const graphValue = bundleRecord["graph"];
  if (graphValue === null || typeof graphValue !== "object") {
    return [{ code: "SCHEMA", message: "graph is not an object" }];
  }
  const graph = graphValue as PersistedGraph;
  const isObjectEntry = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

  // Normalize every bundle member list ONCE: only arrays of plain-object
  // entries survive; anything else is reported as a SCHEMA issue here and
  // excluded, so no later pass ever iterates a malformed member. All passes
  // below read only these normalized lists.
  const normalizeList = <T extends object>(value: unknown, label: string): readonly T[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      issues.push({ code: "SCHEMA", message: `${label} is not an array` });
      return [];
    }
    const out: T[] = [];
    for (const entry of value) {
      if (isObjectEntry(entry)) out.push(entry as T);
      else issues.push({ code: "SCHEMA", message: `${label} contains a non-object entry` });
    }
    return out;
  };

  const unitList = normalizeList<PersistedReasoningUnit>(units, "bundle units");
  const evalList = normalizeList<PersistedEvalCase>(evalCases, "bundle evalCases");
  const nodeList = normalizeList<PersistedGraphNode>(graph.units, "graph units");
  const edgeList = normalizeList<PersistedGraphEdge>(graph.edges, "graph edges");
  const evidenceList = normalizeList<Record<string, unknown>>(graph.evidence, "graph evidence");
  const permissions: readonly string[] = Array.isArray(graph.permissions)
    ? graph.permissions.map((p) => (typeof p === "string" ? p : safeLabel(p)))
    : [];
  if (graph.permissions !== undefined && !Array.isArray(graph.permissions)) {
    issues.push({ code: "SCHEMA", message: "graph permissions is not an array" });
  }
  // Schema validation is defensive: a malformed entry must produce an
  // issue, never a throw, so even validator construction and the validate
  // call itself are wrapped. Construction is deferred to first use so a
  // broken schema directory degrades to SCHEMA issues instead of a throw.
  let validator: ReturnType<typeof createSchemaValidator> | undefined;
  let validatorError: string | undefined;
  const getValidator = (): ReturnType<typeof createSchemaValidator> | undefined => {
    if (validator === undefined && validatorError === undefined) {
      try {
        validator = createSchemaValidator();
      } catch (e) {
        validatorError = e instanceof Error ? e.message : String(e);
      }
    }
    return validator;
  };
  const validateOrIssue = (schema: SchemaName, value: unknown, label: string): void => {
    try {
      const v = getValidator();
      if (v === undefined) {
        issues.push({
          code: "SCHEMA",
          message: `${label}: schema validator unavailable: ${validatorError ?? "unknown error"}`,
        });
        return;
      }
      const r = v.validate(schema, value);
      if (!r.ok) {
        for (const e of r.errors) issues.push({ code: "SCHEMA", message: `${label}: ${e}` });
      }
    } catch (e) {
      issues.push({
        code: "SCHEMA",
        message: `${label}: schema validation failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  // --- schema level -------------------------------------------------------
  validateOrIssue("graph", graph, "graph");
  for (const entry of unitList) {
    validateOrIssue("reasoning-unit", entry, `unit ${safeLabel(entry.id)}`);
  }
  const evidenceIds = new Set<string>();
  for (const ev of evidenceList) {
    validateOrIssue(
      "evidence-reference",
      ev,
      `evidence ${safeLabel((ev as { evidenceId?: unknown })?.evidenceId ?? "<unnamed>")}`,
    );
    if (typeof (ev as { evidenceId?: unknown }).evidenceId === "string") {
      evidenceIds.add((ev as { evidenceId: string }).evidenceId);
    }
    // Runtime-contract alignment, enforced beyond the schema pattern: an
    // evidence contentHash is exactly `sha256:` plus 64 lowercase hex
    // digits (md5-style, shortened and mixed-case values are rejected), so
    // a persisted reference always matches the runtime contract.
    const evHash = (ev as { contentHash?: unknown }).contentHash;
    if (typeof evHash !== "string" || !SHA256_HASH.test(evHash)) {
      issues.push({
        code: "HASH",
        message: `evidence ${safeLabel((ev as { evidenceId?: unknown })?.evidenceId ?? "<unnamed>")} contentHash is not exactly sha256:<64 lowercase hex>`,
      });
    }
  }
  // Embedded evidence references (eval-case input.evidence) carry the same
  // runtime contract as standalone graph evidence.
  for (const c of evalList) {
    const embedded = (c.input as { evidence?: unknown } | undefined)?.evidence;
    if (!Array.isArray(embedded)) continue;
    for (const ev of embedded) {
      if (!isObjectEntry(ev)) continue; // reported by SCHEMA
      const evHash = ev["contentHash"];
      if (typeof evHash !== "string" || !SHA256_HASH.test(evHash)) {
        issues.push({
          code: "HASH",
          message: `eval case ${safeLabel(c.id)} embedded evidence ${safeLabel(ev["evidenceId"])} contentHash is not exactly sha256:<64 lowercase hex>`,
        });
      }
    }
  }

  // --- shipped-fixture evidence verification (EVIDENCE_FIXTURE) ------------
  // When the bundle was loaded from a directory, an evidence entry whose
  // `source` is a bundle-relative fixture reference must name an existing
  // fixture file under that directory whose sha256 matches the entry's
  // contentHash exactly. This is the drift check for shipped evidence:
  // editing a fixture without restamping its reference (or vice versa)
  // fails validation.
  //
  // Source classification (reviewer finding 6): only actual
  // bundle-relative fixture references are checked as files. A source
  // carrying a URI scheme (https://..., s3://...), a URN (urn:...) or a
  // registry key (registry:..., acme:ledger:2026) is a valid NON-FILE
  // source and is never read from disk. A path-like source that is not a
  // safe bundle-relative reference (backslashes, absolute, ".." segment)
  // is refused. Path safety for file references: the bundle and the
  // candidate are resolved with realpathSync and the candidate is rejected
  // if it escapes the bundle — via "..", an absolute component or a
  // symlink/junction — BEFORE any readFileSync, so a hostile artifact
  // cannot smuggle content in from outside the bundle directory.
  {
    const baseDir = bundleRecord["baseDir"];
    if (typeof baseDir === "string" && baseDir !== "") {
      const fixtureRefs: Array<{ evidenceId: unknown; source: unknown; hash: unknown }> = [];
      for (const ev of evidenceList) {
        fixtureRefs.push({
          evidenceId: (ev as { evidenceId?: unknown })?.evidenceId ?? "<unnamed>",
          source: (ev as { source?: unknown }).source,
          hash: (ev as { contentHash?: unknown }).contentHash,
        });
      }
      for (const c of evalList) {
        const embedded = (c.input as { evidence?: unknown } | undefined)?.evidence;
        if (!Array.isArray(embedded)) continue;
        for (const ev of embedded) {
          if (!isObjectEntry(ev)) continue;
          fixtureRefs.push({
            evidenceId: ev["evidenceId"] ?? `<eval case ${safeLabel(c.id)}>`,
            source: ev["source"],
            hash: ev["contentHash"],
          });
        }
      }
      for (const ref of fixtureRefs) {
        const evidenceId = safeLabel(ref.evidenceId ?? "<unnamed>");
        const source = ref.source;
        const hash = ref.hash;
        if (typeof source !== "string" || source === "") continue; // SCHEMA covers it
        const kind = classifyEvidenceSource(source);
        if (kind === "unsafe-path") {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} source "${safeLabel(source)}" is not a safe bundle-relative fixture path`,
          });
          continue;
        }
        if (kind === "non-file") continue; // valid non-file source: never read
        if (typeof hash !== "string" || !SHA256_HASH.test(hash)) continue; // HASH covers it
        const absBase = resolve(baseDir);
        const baseReal = (() => {
          try {
            return realpathSync(absBase);
          } catch {
            return undefined; // bundle dir itself missing: the read fails below
          }
        })();
        const resolved = resolve(absBase, source);
        if (!resolved.startsWith(absBase.endsWith(sep) ? absBase : absBase + sep)) {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} source "${safeLabel(source)}" resolves outside the bundle directory`,
          });
          continue;
        }
        // Authoritative realpath check: a symlink or junction whose target
        // lies outside the bundle is rejected before any read.
        let realCandidate: string;
        try {
          realCandidate = realpathSync(resolved);
        } catch {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} references fixture "${safeLabel(source)}" which does not exist under the bundle directory`,
          });
          continue;
        }
        const baseForCheck = baseReal ?? absBase;
        if (
          realCandidate === baseForCheck ||
          !realCandidate.startsWith(baseForCheck.endsWith(sep) ? baseForCheck : baseForCheck + sep)
        ) {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} source "${safeLabel(source)}" resolves outside the bundle directory`,
          });
          continue;
        }
        let bytes: Buffer;
        try {
          bytes = readFileSync(realCandidate);
        } catch {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} references fixture "${safeLabel(source)}" which does not exist under the bundle directory`,
          });
          continue;
        }
        const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        if (actual !== hash) {
          issues.push({
            code: "EVIDENCE_FIXTURE",
            message: `evidence ${evidenceId} contentHash does not match fixture file bytes (${safeLabel(source)}): expected ${hash}, found ${actual}`,
          });
        }
      }
    }
  }

  // --- unit resolution ----------------------------------------------------
  const unitById = new Map<string, PersistedReasoningUnit>();
  for (const entry of unitList) {
    const u = entry; // normalized above: always an object, never null
    if (typeof u.id !== "string") {
      issues.push({
        code: "SCHEMA",
        message: `bundle contains a reasoning unit whose id is not a string (${safeLabel(u.id)})`,
      });
      continue;
    }
    if (unitById.has(u.id)) {
      issues.push({ code: "UNIT_RESOLUTION", message: `duplicate unit id "${safeLabel(u.id)}"` });
    }
    unitById.set(u.id, u);
  }
  const nodeById = new Map<string, PersistedGraphNode>();
  for (const entry of nodeList) {
    const node = entry; // normalized above
    if (typeof node.nodeId !== "string") {
      issues.push({
        code: "SCHEMA",
        message: `graph.units contains an entry whose nodeId is not a string (${safeLabel(node.nodeId)})`,
      });
      // Register under the raw (non-string) key anyway: the unit-resolution
      // lookup below then reports a semantic UNIT_RESOLUTION issue for the
      // malformed node instead of collapsing it into generic schema noise.
      // String-keyed lookups elsewhere never match this key, and the cycle
      // pass only compares string endpoints, so the extra entry is inert.
    }
    if (nodeById.has(node.nodeId)) {
      issues.push({
        code: "UNIT_RESOLUTION",
        message: `duplicate node id "${safeLabel(node.nodeId)}"`,
      });
    }
    nodeById.set(node.nodeId, node);
    const unit = unitById.get(node.unitId);
    if (!unit) {
      issues.push({
        code: "UNIT_RESOLUTION",
        message: `node "${safeLabel(node.nodeId)}" references unknown unit "${safeLabel(node.unitId)}"`,
      });
      continue;
    }
    if (node.unitVersion === undefined) {
      issues.push({
        code: "UNIT_RESOLUTION",
        message: `node "${safeLabel(node.nodeId)}" does not pin a unitVersion`,
      });
    } else if (node.unitVersion !== unit.version) {
      issues.push({
        code: "UNIT_RESOLUTION",
        message: `node "${safeLabel(node.nodeId)}" pins unitVersion ${safeLabel(node.unitVersion)} but unit ${safeLabel(unit.id)} is ${safeLabel(unit.version)}`,
      });
    }
    const loopFlag = node.isBoundedLoop ?? false;
    if (loopFlag !== (unit.kind === "bounded-loop")) {
      issues.push({
        code: "LOOP",
        message: `node "${safeLabel(node.nodeId)}" isBoundedLoop=${loopFlag} disagrees with unit kind "${safeLabel(unit.kind)}"`,
      });
    }
  }

  // --- loop analysis (needed by port and coverage checks) ------------------
  // Duplicate port names inside one unit (reviewer finding 7): a unit whose
  // inputs or outputs carry the same name twice makes every find() below
  // resolve to an arbitrary one of the duplicates, so edge lookup, type
  // checking and required-input coverage would silently conflate distinct
  // ports. Reported BEFORE the port/coverage passes so the conflation is
  // visible, not swallowed. Non-object or non-string-named ports are left
  // to SCHEMA. Conflicting duplicate types are called out in the message.
  {
    const dupIssues: Array<{ code: "PORT"; message: string }> = [];
    const checkPorts = (unitId: string, direction: "input" | "output", ports: unknown): void => {
      if (!Array.isArray(ports)) return; // SCHEMA covers non-arrays
      const seen = new Map<string, unknown>();
      for (const p of ports) {
        if (typeof p !== "object" || p === null) continue; // SCHEMA covers it
        const name = (p as { name?: unknown }).name;
        if (typeof name !== "string") continue; // SCHEMA covers it
        const prior = seen.get(name);
        if (prior === undefined) {
          seen.set(name, p);
          continue;
        }
        const priorType = (prior as { type?: unknown }).type;
        const type = (p as { type?: unknown }).type;
        const conflicting = type !== undefined && priorType !== undefined && type !== priorType;
        dupIssues.push({
          code: "PORT",
          message: conflicting
            ? `unit ${safeLabel(unitId)} declares duplicate ${direction} port "${safeLabel(name)}" with conflicting types "${safeLabel(priorType)}" and "${safeLabel(type)}"`
            : `unit ${safeLabel(unitId)} declares duplicate ${direction} port "${safeLabel(name)}"`,
        });
      }
    };
    for (const u of unitList) {
      if (typeof u.id !== "string") continue; // reported above
      checkPorts(u.id, "input", u.inputs);
      checkPorts(u.id, "output", u.outputs);
    }
    issues.push(...dupIssues);
  }

  const loopNodeIds = new Set(
    nodeList
      .filter((n) => n.isBoundedLoop === true && typeof n.nodeId === "string")
      .map((n) => n.nodeId as string),
  );
  const exitByLoop = new Map<string, PersistedGraphNode>();
  for (const loopId of loopNodeIds) {
    const loop = nodeById.get(loopId);
    if (!loop) continue;
    const exits: PersistedGraphNode[] = [];
    for (const e of edgeList) {
      if (e.from !== loopId || e.kind !== "control") continue;
      // A control SELF edge (loop -> loop) is a dependency cycle, never a
      // control edge to an exit-condition node: counting it as one would
      // let the loop be its own exit and its self edge be excused as the
      // unique feedback edge, silently bypassing cycle detection.
      if (e.to === loopId) continue;
      const target = nodeById.get(e.to);
      if (!target) continue;
      const unit = unitById.get(target.unitId);
      if (!unit) continue;
      if (
        (Array.isArray(unit.outputs) ? unit.outputs : []).some(
          (p) => p?.name === "continue" && p.type === "boolean",
        )
      ) {
        exits.push(target);
      }
    }
    if (exits.length === 1) exitByLoop.set(loopId, exits[0]!);
  }
  /** Body-feed targets: unnamed data feeds and array->object element feeds
   * out of a bounded-loop node. */
  const bodyNodeIds = new Set<string>();
  /** Nodes fed by an UNNAMED data feed out of a bounded loop: the feed
   * binds to the body's sole object-typed input (element feed). */
  const unnamedFeedNodeIds = new Set<string>();
  for (const e of edgeList) {
    if (typeof e.from !== "string" || typeof e.to !== "string") continue;
    if (!loopNodeIds.has(e.from) || e.kind !== "data") continue;
    const target = nodeById.get(e.to);
    const source = nodeById.get(e.from);
    if (!target || !source) continue;
    const targetUnit = unitById.get(target.unitId);
    const sourceUnit = unitById.get(source.unitId);
    if (!targetUnit || !sourceUnit) continue;
    if (e.toPort === undefined) {
      bodyNodeIds.add(e.to);
      unnamedFeedNodeIds.add(e.to);
      continue;
    }
    const from = (Array.isArray(sourceUnit.outputs) ? sourceUnit.outputs : []).find(
      (p) => p?.name === e.fromPort,
    );
    const to = (Array.isArray(targetUnit.inputs) ? targetUnit.inputs : []).find(
      (p) => p?.name === e.toPort,
    );
    if (from && to && from.type === "array" && to.type === "object") bodyNodeIds.add(e.to);
  }

  // --- dependency cycles ---------------------------------------------------
  // Every edge kind (data, control, unnamed evidence) is a dependency. The
  // compiler adapter lowers edges without input ports to dependency-only
  // compiler edges, so the COMPILE pass also sees cycles carried by control
  // or unnamed evidence edges; this pass reads the normalized edge list
  // directly for its own, richer reports. Before cycle detection it removes
  // exactly ONE edge per declared loop: the loop's
  // uniquely valid feedback edge — a single control edge from the loop's
  // unique exit node (boolean "continue" output) back to the loop node.
  // Every other back-edge remains and is reported: body->loop returns,
  // evidence or data returns, control cycles among other nodes, unnamed
  // edges, duplicate feedback edges, and returns from unrelated
  // direct-successor nodes.
  {
    const depEdges: Array<{ from: string; to: string; edge: PersistedGraphEdge }> = [];
    for (const e of edgeList) {
      if (typeof e.from !== "string" || typeof e.to !== "string") continue; // reported above
      if (nodeById.has(e.from) && nodeById.has(e.to)) {
        depEdges.push({ from: e.from, to: e.to, edge: e });
      }
    }
    // The feedback edge is removed only when it is unique: an exit node with
    // two control edges back to the loop is ambiguous, so both remain and
    // the cycle is reported.
    const removedFeedback = new Set<object>();
    for (const [loopId, exit] of exitByLoop) {
      const candidates = edgeList.filter(
        (e) => e.from === exit.nodeId && e.to === loopId && e.kind === "control",
      );
      if (candidates.length === 1) removedFeedback.add(candidates[0]!);
    }
    const cycleEdges = depEdges.filter((d) => !removedFeedback.has(d.edge));
    const forward = new Map<string, string[]>();
    const reverse = new Map<string, string[]>();
    const link = (m: Map<string, string[]>, k: string, v: string): void => {
      const list = m.get(k);
      if (list) list.push(v);
      else m.set(k, [v]);
    };
    for (const e of cycleEdges) {
      link(forward, e.from, e.to);
      link(reverse, e.to, e.from);
    }
    // Kosaraju's SCC pass, iterative: artifact graphs can be large, so no
    // recursion.
    const finishOrder: string[] = [];
    const seen = new Set<string>();
    for (const start of nodeById.keys()) {
      if (seen.has(start)) continue;
      seen.add(start);
      const stack: string[] = [start];
      const nextIndex = new Map<string, number>([[start, 0]]);
      while (stack.length > 0) {
        const n = stack[stack.length - 1]!;
        const neighbors = forward.get(n) ?? [];
        const i = nextIndex.get(n) ?? 0;
        if (i < neighbors.length) {
          nextIndex.set(n, i + 1);
          const w = neighbors[i]!;
          if (!seen.has(w)) {
            seen.add(w);
            nextIndex.set(w, 0);
            stack.push(w);
          }
        } else {
          finishOrder.push(stack.pop()!);
        }
      }
    }
    const component = new Map<string, number>();
    const sccs: string[][] = [];
    for (let i = finishOrder.length - 1; i >= 0; i--) {
      const start = finishOrder[i]!;
      if (component.has(start)) continue;
      const members: string[] = [];
      const compId = sccs.length;
      component.set(start, compId);
      const stack = [start];
      while (stack.length > 0) {
        const n = stack.pop()!;
        members.push(n);
        for (const w of reverse.get(n) ?? []) {
          if (!component.has(w)) {
            component.set(w, compId);
            stack.push(w);
          }
        }
      }
      sccs.push(members);
    }
    const selfLoopIds = new Set(cycleEdges.filter((e) => e.from === e.to).map((e) => e.from));
    for (const members of sccs) {
      const ids = [...members].sort();
      if (ids.length === 1) {
        const only = ids[0]!;
        if (selfLoopIds.has(only)) {
          issues.push({
            code: "DEPENDENCY_CYCLE",
            message: `node "${safeLabel(only)}" depends on itself through a self edge`,
          });
        }
        continue;
      }
      const loopMembers = ids.filter((id) => loopNodeIds.has(id));
      if (loopMembers.length > 1) {
        issues.push({
          code: "DEPENDENCY_CYCLE",
          message: `dependency cycle spans multiple bounded loops (${loopMembers
            .map((id) => `"${safeLabel(id)}"`)
            .join(", ")})`,
        });
      } else if (loopMembers.length === 1) {
        issues.push({
          code: "DEPENDENCY_CYCLE",
          message: `dependency cycle passes through bounded loop "${safeLabel(loopMembers[0])}" (nodes: ${ids.map((id) => `"${safeLabel(id)}"`).join(", ")})`,
        });
      } else if (ids.every((id) => bodyNodeIds.has(id))) {
        issues.push({
          code: "DEPENDENCY_CYCLE",
          message: `bounded loop body contains an internal dependency cycle involving nodes ${ids
            .map((id) => `"${safeLabel(id)}"`)
            .join(
              ", ",
            )}; without an explicit feedback-edge marker the iteration order is ambiguous`,
        });
      } else {
        issues.push({
          code: "DEPENDENCY_CYCLE",
          message: `dependency cycle outside any declared bounded loop, involving nodes ${ids
            .map((id) => `"${safeLabel(id)}"`)
            .join(", ")}`,
        });
      }
    }
  }

  // --- edges and ports ----------------------------------------------------
  const incoming: Array<{ edge: PersistedGraphEdge; node: PersistedGraphNode }> = [];
  for (const e of edgeList) {
    const from = nodeById.get(e.from);
    const to = nodeById.get(e.to);
    if (!from || !to) {
      issues.push({
        code: "PORT",
        message: `edge ${safeLabel(e.from)}->${safeLabel(e.to)} references an unknown node`,
      });
      continue;
    }
    const fromUnit = unitById.get(from.unitId);
    const toUnit = unitById.get(to.unitId);
    if (!fromUnit || !toUnit) continue; // already reported
    if (e.kind === "data" && e.fromPort === undefined) {
      issues.push({
        code: "PORT",
        message: `data edge ${safeLabel(e.from)}->${safeLabel(e.to)} names no fromPort`,
      });
    }
    if (e.kind === "data" && e.toPort === undefined && !loopNodeIds.has(e.from)) {
      issues.push({
        code: "PORT",
        message: `data edge ${safeLabel(e.from)}->${safeLabel(e.to)} names no toPort and does not leave a bounded loop`,
      });
    }
    if (e.fromPort !== undefined) {
      const out = (Array.isArray(fromUnit.outputs) ? fromUnit.outputs : []).find(
        (p) => p?.name === e.fromPort,
      );
      if (!out) {
        issues.push({
          code: "PORT",
          message: `edge ${safeLabel(e.from)}->${safeLabel(e.to)} names unknown output port "${safeLabel(e.fromPort)}" on unit ${safeLabel(fromUnit.id)}`,
        });
      } else if (e.toPort !== undefined) {
        const inp = (Array.isArray(toUnit.inputs) ? toUnit.inputs : []).find(
          (p) => p?.name === e.toPort,
        );
        if (!inp) {
          issues.push({
            code: "PORT",
            message: `edge ${safeLabel(e.from)}->${safeLabel(e.to)} names unknown input port "${safeLabel(e.toPort)}" on unit ${safeLabel(toUnit.id)}`,
          });
        } else {
          const isElementFeed =
            loopNodeIds.has(e.from) && out.type === "array" && inp.type === "object";
          if (!isElementFeed && out.type !== inp.type) {
            issues.push({
              code: "PORT",
              message: `edge ${safeLabel(e.from)}->${safeLabel(e.to)} type mismatch: "${safeLabel(e.fromPort)}":${safeLabel(out.type)} -> "${safeLabel(e.toPort)}":${safeLabel(inp.type)}`,
            });
          }
        }
      }
    }
    incoming.push({ edge: e, node: to });
  }

  // --- required input coverage --------------------------------------------
  for (const entry of nodeList) {
    const node = entry; // normalized above
    const unit = unitById.get(node.unitId);
    if (!unit) continue;
    const isBody = bodyNodeIds.has(node.nodeId);
    const hasIncomingEvidenceEdge = incoming.some(
      (i) => i.node.nodeId === node.nodeId && i.edge.kind === "evidence",
    );
    const unitInputs = Array.isArray(unit.inputs) ? unit.inputs : [];
    const evidenceTypedPorts = unitInputs.filter((p) => p?.type === "evidence");
    // An unnamed evidence edge is only unambiguous when the node has
    // exactly one evidence-typed port; it covers that port and no other.
    const unnamedEvidenceCovers = hasIncomingEvidenceEdge && evidenceTypedPorts.length === 1;
    // An unnamed loop body feed is an element feed: it binds the loop's
    // array output to the body's sole object-typed input. When the body
    // has several object inputs, each needs its own named feed.
    const objectTypedPorts = unitInputs.filter((p) => p?.type === "object");
    const unnamedFeedCovers =
      isBody && unnamedFeedNodeIds.has(node.nodeId) && objectTypedPorts.length === 1;
    for (const port of unitInputs) {
      if (typeof port !== "object" || port === null) continue; // reported by SCHEMA
      if (!port.required) continue;
      // Only DATA edges satisfy a required data input: control edges carry
      // no payload into a port, and evidence edges are covered through the
      // evidenceEdgeToPort / unnamedEvidenceCovers branches below.
      const coveredByEdge = incoming.some(
        (i) =>
          i.node.nodeId === node.nodeId && i.edge.kind === "data" && i.edge.toPort === port.name,
      );
      const staticBound = (Array.isArray(node.staticBindings) ? node.staticBindings : []).some(
        (b) => b?.port === port.name,
      );
      const evidenceBound = (
        Array.isArray(node.evidenceBindings) ? node.evidenceBindings : []
      ).some((b) => b?.port === port.name);
      const evidenceEdgeToPort = incoming.some(
        (i) =>
          i.node.nodeId === node.nodeId &&
          i.edge.kind === "evidence" &&
          i.edge.toPort === port.name,
      );
      const covered =
        coveredByEdge ||
        staticBound ||
        evidenceBound ||
        evidenceEdgeToPort ||
        (port.type === "evidence" && unnamedEvidenceCovers) ||
        (port.type === "object" && unnamedFeedCovers);
      if (!covered) {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" required input "${safeLabel(port.name)}" has no edge, static or evidence binding`,
        });
      }
    }
    for (const b of Array.isArray(node.staticBindings) ? node.staticBindings : []) {
      if (typeof b !== "object" || b === null) continue; // reported by SCHEMA
      const port = unitInputs.find((p) => p?.name === b.port);
      if (!port) {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" static binding names unknown input port "${safeLabel(b.port)}"`,
        });
      } else if (port.type === "evidence") {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" static binding targets evidence port "${safeLabel(b.port)}" (use an evidence binding)`,
        });
      }
    }
    for (const b of Array.isArray(node.evidenceBindings) ? node.evidenceBindings : []) {
      if (typeof b !== "object" || b === null) continue; // reported by SCHEMA
      const port = unitInputs.find((p) => p?.name === b.port);
      if (!port) {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" evidence binding names unknown input port "${safeLabel(b.port)}"`,
        });
      } else if (port.type !== "evidence") {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" evidence binding targets "${safeLabel(b.port)}" of type ${safeLabel(port.type)}`,
        });
      }
      if (!evidenceIds.has(b.evidenceId)) {
        issues.push({
          code: "COVERAGE",
          message: `node "${safeLabel(node.nodeId)}" evidence binding references unknown evidence "${safeLabel(b.evidenceId)}"`,
        });
      }
    }
  }

  // --- capability and permission consistency -------------------------------
  for (const entry of unitList) {
    const unit = entry;
    const caps = unit.requiredCapabilities;
    if (caps !== undefined && !Array.isArray(caps)) {
      issues.push({
        code: "CAPABILITY",
        message: `unit ${safeLabel(unit.id)} declares requiredCapabilities that is not an array`,
      });
      continue;
    }
    for (const cap of caps ?? []) {
      if (typeof cap !== "string") {
        issues.push({
          code: "CAPABILITY",
          message: `unit ${safeLabel(unit.id)} requires a non-string capability`,
        });
        continue;
      }
      // A requirement may name either a concrete capability ("money.add")
      // or a grant bundle ("capability:money"): both are known names; an
      // unknown name of either shape is reported, and a known name is then
      // checked against the graph's permission grants.
      const isGrantBundle = Object.hasOwn(CAPABILITY_GRANTS, cap);
      if (!isCapabilityName(cap) && !isGrantBundle) {
        issues.push({
          code: "CAPABILITY",
          message: `unit ${safeLabel(unit.id)} requires unknown capability "${cap}" (closed set: ${CAPABILITY_NAMES.join(", ")})`,
        });
        continue;
      }
      if (!capabilityGranted(cap, permissions)) {
        issues.push({
          code: "CAPABILITY",
          message: `unit ${safeLabel(unit.id)} requires "${cap}" not granted by graph permissions [${permissions.join(", ")}]`,
        });
      }
    }
  }

  // --- permission reconciliation (closed vocabulary, fail closed) ---------
  // The graph's permission set must actually control what units invoke.
  // Every allowedTools entry must be a supported tool name in the closed
  // vocabulary, and the graph must declare the permission that tool maps
  // to. Anything outside the closed vocabulary — including a remote/cloud
  // model declaration, for which no explicit permission exists — fails
  // closed. A model-call unit must declare a model-execution tool: a model
  // call with no model tool declared is a mismatch, not a harmless
  // omission.
  for (const entry of unitList) {
    const unit = entry;
    if (unit.allowedTools !== undefined && !Array.isArray(unit.allowedTools)) {
      issues.push({
        code: "PERMISSION",
        message: `unit ${safeLabel(unit.id)} declares allowedTools that is not an array`,
      });
      continue;
    }
    const tools = Array.isArray(unit.allowedTools) ? unit.allowedTools : [];
    let declaresModelTool = false;
    for (const tool of tools) {
      if (typeof tool !== "string") {
        issues.push({
          code: "PERMISSION",
          message: `unit ${safeLabel(unit.id)} declares a non-string allowed tool (${safeLabel(tool)})`,
        });
        continue;
      }
      const required = requiredPermissionForTool(tool);
      if (required === undefined) {
        issues.push({
          code: "PERMISSION",
          message: `unit ${safeLabel(unit.id)} declares unsupported tool "${safeLabel(tool)}" (closed vocabulary: "local-model:inference", "money.add", "money.subtract", "money.invariant", "ledger.append", "lexical.search", "registry.read")`,
        });
        continue;
      }
      if (isModelTool(tool)) declaresModelTool = true;
      if (!permissions.includes(required)) {
        issues.push({
          code: "PERMISSION",
          message: `unit ${safeLabel(unit.id)} declares tool "${tool}" requiring graph permission "${required}" not granted by [${permissions.join(", ")}]`,
        });
      }
    }
    if (unit.kind === "model-call" && !declaresModelTool) {
      issues.push({
        code: "PERMISSION",
        message: `model-call unit ${safeLabel(unit.id)} declares no model-execution tool (expected "local-model:inference")`,
      });
    }
  }

  // --- authorization and metadata coherence (PRD 5.3/5.5/5.7) --------------
  // Scope declarations must agree with the graph's authorization boundaries
  // and with each unit's declared behavior; a mismatch is reported as AUTH.
  {
    const ab = isObjectEntry(graph.authorizationBoundaries)
      ? graph.authorizationBoundaries
      : undefined;
    const clientScope = isObjectEntry(ab?.["client"]) ? ab?.["client"]["scope"] : undefined;
    const network = ab?.["network"];
    const singleClient = clientScope === "single-client";
    for (const entry of unitList) {
      const unit = entry;
      if (unit.scope === "client-local" && !singleClient) {
        issues.push({
          code: "AUTH",
          message: `unit ${safeLabel(unit.id)} is client-local but the graph is not bound to a single client (client.scope ${safeLabel(clientScope)})`,
        });
      }
      if (unit.kind === "model-call" && network === "none") {
        issues.push({
          code: "AUTH",
          message: `unit ${safeLabel(unit.id)} is a model call but the graph's network scope is "none" (no egress authorized)`,
        });
      }
      if (
        unit.kind === "deterministic" &&
        Array.isArray(unit.allowedTools) &&
        unit.allowedTools.length > 0
      ) {
        issues.push({
          code: "AUTH",
          message: `deterministic unit ${safeLabel(unit.id)} declares allowedTools; a deterministic unit invokes no tools`,
        });
      }
      const se = isObjectEntry(unit.sideEffects) ? unit.sideEffects : undefined;
      const classification = se?.["classification"];
      const approvalRequired = se?.["approvalRequired"];
      if (
        (classification === "irreversible" || classification === "non-idempotent") &&
        approvalRequired !== true
      ) {
        issues.push({
          code: "AUTH",
          message: `unit ${safeLabel(unit.id)} declares side effects "${safeLabel(classification)}" without requiring approval`,
        });
      }
    }
    const evidenceList = Array.isArray(graph.evidence) ? graph.evidence : [];
    for (const ev of evidenceList) {
      if (!isObjectEntry(ev)) continue; // reported by SCHEMA
      if (ev["scope"] === "client" && !singleClient) {
        issues.push({
          code: "AUTH",
          message: `evidence ${safeLabel(ev["evidenceId"])} is client-scoped but the graph is not bound to a single client (client.scope ${safeLabel(clientScope)})`,
        });
      }
    }
  }

  // --- loop semantics ------------------------------------------------------
  for (const loopId of loopNodeIds) {
    const loop = nodeById.get(loopId);
    if (!loop) continue;
    if (loop.maxIterations === undefined) {
      issues.push({
        code: "LOOP",
        message: `loop "${safeLabel(loopId)}" declares no maxIterations`,
      });
    } else if (
      !Number.isInteger(loop.maxIterations) ||
      loop.maxIterations < 1 ||
      loop.maxIterations > GLOBAL_LIMIT_BOUNDS.maxLoopIterations
    ) {
      issues.push({
        code: "LOOP",
        message: `loop "${safeLabel(loopId)}" maxIterations ${safeLabel(loop.maxIterations)} outside 1..${GLOBAL_LIMIT_BOUNDS.maxLoopIterations}`,
      });
    }
    const exit = exitByLoop.get(loopId);
    if (!exit) {
      issues.push({
        code: "LOOP",
        message: `loop "${safeLabel(loopId)}" has no single control-edge exit node with a boolean "continue" output`,
      });
    } else {
      const feedback = edgeList.some(
        (e) => e.from === exit.nodeId && e.to === loopId && e.kind === "control",
      );
      if (!feedback) {
        issues.push({
          code: "LOOP",
          message: `loop "${safeLabel(loopId)}" has no control feedback edge from exit "${safeLabel(exit.nodeId)}"`,
        });
      }
    }
    const feeds = edgeList.some(
      (e) => e.from === loopId && e.kind === "data" && bodyNodeIds.has(e.to),
    );
    if (!feeds) {
      issues.push({ code: "LOOP", message: `loop "${safeLabel(loopId)}" has no body feed edge` });
    }
  }

  // --- content hashes ------------------------------------------------------
  const checkHash = (what: string, artifact: object): void => {
    const hash = (artifact as { contentHash?: unknown }).contentHash;
    if (typeof hash !== "string" || !SHA256_HASH.test(hash)) {
      issues.push({ code: "HASH", message: `${what} contentHash is not sha256:<64 hex>` });
      return;
    }
    if (options.strictContentHashes) {
      let v: ContentHashVerification;
      try {
        v = verifyArtifactContentHash(artifact);
      } catch (e) {
        issues.push({
          code: "HASH",
          message: `${what} content could not be canonicalized for hashing: ${
            e instanceof Error ? e.message : String(e)
          }`,
        });
        return;
      }
      if (!v.ok) {
        issues.push({
          code: "HASH",
          message: `${what} contentHash does not match content (expected ${v.expected}, found ${v.actual})`,
        });
      }
    }
  };
  checkHash(`graph ${safeLabel(graph.id)}`, graph);
  for (const entry of unitList) {
    checkHash(`unit ${safeLabel(entry.id)}`, entry);
  }

  // --- eval fixtures -------------------------------------------------------
  for (const c of evalList) {
    const evalId = safeLabel(c.id);
    validateOrIssue("eval-case", c, `eval case ${evalId}`);
    const expected: unknown = c.expected;
    const checks: readonly unknown[] = isObjectEntry(expected)
      ? Array.isArray(expected["checks"])
        ? expected["checks"]
        : []
      : [];
    if (expected !== undefined && isObjectEntry(expected) && !Array.isArray(expected["checks"])) {
      issues.push({
        code: "EVAL",
        message: `eval case ${evalId}: expected.checks is not an array`,
      });
    }
    for (const check of checks) {
      try {
        // The eval-case schema is authoritative for check shape; the cast
        // only narrows the normalized collection entry. The call remains
        // fail-closed: an inexpressible check throws into the EVAL issue.
        persistedEvalCheckToMetric(check as PersistedEvalCheck);
      } catch (e) {
        issues.push({
          code: "EVAL",
          message: `eval case ${evalId}: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
  }

  // --- current-compiler compatibility, where representable ------------------
  const hasBlockingIssues = issues.some((i) =>
    ["SCHEMA", "UNIT_RESOLUTION", "PORT", "DEPENDENCY_CYCLE"].includes(i.code),
  );
  if (!hasBlockingIssues) {
    try {
      const lowered = persistedGraphToCompileInput(graph, unitList);
      if (!lowered.ok) {
        for (const e of lowered.errors ?? []) {
          issues.push({ code: "COMPILE", message: `not representable for the compiler: ${e}` });
        }
      } else {
        try {
          await compileGraph(lowered.input!);
        } catch (e) {
          if (e instanceof CompileError) {
            issues.push({ code: "COMPILE", message: `${e.code}: ${e.message}` });
          } else {
            issues.push({ code: "COMPILE", message: String(e) });
          }
        }
      }
    } catch (e) {
      issues.push({ code: "COMPILE", message: `lowering failed: ${String(e)}` });
    }
  }

  return issues;
}

const CAPABILITY_GRANTS: Record<string, readonly string[]> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, readonly string[]>, {
    "capability:money": ["money.add", "money.subtract", "money.invariant"],
    "capability:ledger": ["ledger.append"],
    "capability:retrieval": ["lexical.search"],
    "local-read": ["registry.read"],
  }),
);

function capabilityGranted(cap: string, permissions: readonly string[]): boolean {
  // A grant-bundle requirement is satisfied by the graph declaring that
  // permission itself; a concrete capability is satisfied by any permission
  // whose grant list contains it. Own-key reads only.
  if (Object.hasOwn(CAPABILITY_GRANTS, cap)) return permissions.includes(cap);
  return permissions.some(
    (p) => Object.hasOwn(CAPABILITY_GRANTS, p) && CAPABILITY_GRANTS[p]!.includes(cap),
  );
}
