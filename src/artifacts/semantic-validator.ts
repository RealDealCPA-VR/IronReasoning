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
 *                    evidence-typed port only), a loop element feed into a
 *                    body's sole object-typed port, or a loop exit
 *                    condition's scheduler-derived scalar inputs (the
 *                    scheduler derives iteration state for exit nodes; see
 *                    docs/architecture.md). Unnamed edges never blanket-
 *                    cover every port of a body or exit node.
 *   CAPABILITY       required capabilities are known names and covered by
 *                    the graph's permission grants
 *   LOOP             bounded loops declare 1..maxLoopIterations, have a
 *                    control edge to a boolean-"continue" exit node, a
 *                    control feedback edge, and at least one body feed
 *   HASH             sha256:<64 hex> content hashes; with
 *                    `strictContentHashes`, also verified against content
 *   COMPILE          compatibility with the current compiler where the
 *                    shapes are representable (see persist-adapter.ts)
 *   EVAL             eval-case fixtures validate and use expressible ops
 *
 * Failure is reported, not thrown: every issue is returned with a code so a
 * reviewer sees all violations of an artifact at once.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isProxy } from "node:util/types";
import { createSchemaValidator } from "../schema/loader.js";
import type { SchemaName } from "../schema/loader.js";
import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
import { CAPABILITY_NAMES, isCapabilityName } from "../domain/capability.js";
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
): unknown {
  if (value === null) return null;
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
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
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
  if (Object.getOwnPropertySymbols(v).length > 0) {
    issues.push({ code: "SCHEMA", message: `${label}: ${path}: symbol-keyed property` });
    return DESCRIPTOR_UNSAFE;
  }
  ancestors.add(v);
  try {
    if (Array.isArray(v)) {
      for (const name of Object.getOwnPropertyNames(v)) {
        if (name === "length") continue;
        if (!/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= v.length) {
          issues.push({
            code: "SCHEMA",
            message: `${label}: ${path}: unsupported own property "${name}" on array`,
          });
          return DESCRIPTOR_UNSAFE;
        }
      }
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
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
        const child = descriptorSafeNormalize(d.value, label, issues, `${path}[${i}]`, ancestors);
        if (child === DESCRIPTOR_UNSAFE) return DESCRIPTOR_UNSAFE;
        out.push(child);
      }
      return out;
    }
    // Null-prototype target with explicitly defined own data properties:
    // an own "__proto__" key on the hostile object stays an ordinary data
    // property on the copy (it can never mutate the copy's prototype) and
    // inherited fields from the source can never be consulted because only
    // own descriptors are read.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(v)) {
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
      const child = descriptorSafeNormalize(d.value, label, issues, `${path}.${name}`, ancestors);
      if (child === DESCRIPTOR_UNSAFE) return DESCRIPTOR_UNSAFE;
      Object.defineProperty(out, name, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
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
  return evalCases.length > 0 ? { graph, units, evalCases } : { graph, units };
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
  const exitNodeIds = new Set([...exitByLoop.values()].map((n) => n.nodeId));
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
  // compiler adapter drops edges without input ports, so a cycle carried by
  // control or unnamed evidence edges would be invisible to the COMPILE pass
  // below; this pass reads the normalized edge list directly. Before cycle
  // detection it removes exactly ONE edge per declared loop: the loop's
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
    const isExit = exitNodeIds.has(node.nodeId);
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
        (port.type === "object" && unnamedFeedCovers) ||
        // Loop exit conditions receive their inputs from scheduler-derived
        // iteration state (remaining work, iteration counter), not from
        // graph edges; scalar exit inputs are covered on that documented
        // basis. See docs/architecture.md, "Bounded loops".
        (isExit && (port.type === "string" || port.type === "number" || port.type === "boolean"));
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

const CAPABILITY_GRANTS: Record<string, readonly string[]> = {
  "capability:money": ["money.add", "money.subtract", "money.invariant"],
  "capability:ledger": ["ledger.append"],
  "capability:retrieval": ["lexical.search"],
  "local-read": ["registry.read"],
};

function capabilityGranted(cap: string, permissions: readonly string[]): boolean {
  // A grant-bundle requirement is satisfied by the graph declaring that
  // permission itself; a concrete capability is satisfied by any permission
  // whose grant list contains it.
  if (Object.hasOwn(CAPABILITY_GRANTS, cap)) return permissions.includes(cap);
  return permissions.some((p) => (CAPABILITY_GRANTS[p] ?? []).includes(cap));
}
