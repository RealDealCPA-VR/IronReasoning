/**
 * Graph compiler.
 *
 * Takes a graph definition (nodes + edges) and produces a compiled artifact:
 * a deterministically ordered execution plan. The compiler is pure: same
 * input, same output. It rejects, before compiling anything:
 *
 *   - references to nodes or capabilities that do not exist
 *   - type mismatches on edges (producer output type vs consumer input type)
 *   - cycles that cross a bounded-loop boundary, and internal cycles whose
 *     iteration order would be ambiguous: the graph format has no explicit
 *     feedback-edge marker, so a cycle inside a loop body is rejected rather
 *     than guessed at by deleting internal edges
 *   - graphs over the declared limits (nodes, edges, max fan-in/out)
 *   - required capabilities not granted by the declared permission set
 *   - static input lists longer than the node's input slots, and edges whose
 *     output-field selection does not match the producer's declared outputs
 *
 * Producers may declare the named fields of their output envelope
 * (`outputs`); a downstream slotted edge then selects exactly one of them
 * (`fromOutput`), deterministically, with no operation-name inference.
 * Producers that declare no outputs (custom capabilities) pass their whole
 * output envelope downstream, exactly as before.
 *
 * Failure is fail-closed: one CompileError with a machine-readable code and
 * human detail, first offending element reported.
 */

import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
import types from "node:util/types";
import { GRAPH_PERMISSIONS } from "../domain/permissions.js";
import type { PersistedPermission } from "../domain/persisted.js";
import {
  assertCanonicalJson,
  CanonicalJsonError,
  canonicalJson,
} from "../shared/canonical-json.js";

export type CapabilityName = string;

export interface BoundedLoop {
  /**
   * Node ids that participate in the loop body.
   *
   * Note: the compiler validates and orders loop bodies, but runtime loop
   * execution is NOT implemented; this metadata is carried in the artifact
   * for future runtime work only.
   */
  bodyNodeIds: readonly string[];
  /** Hard cap on iterations. Must be >= 1. */
  maxIterations: number;
  /** Node id whose condition terminates the loop; must be in bodyNodeIds. */
  conditionNodeId: string;
}

export interface GraphNodeDef {
  id: string;
  /** Operation kind; must be a registered capability name. */
  op: CapabilityName;
  /** Type produced; used for edge type checking. Use "unit" for no value. */
  outputType: string;
  /** Accepted input types in edge order. */
  inputTypes: readonly string[];
  /**
   * Input port names, slot by slot, in edge order. Optional: when absent
   * the compiled artifact carries an empty list and the runtime passes the
   * node's input as a positional ARRAY. When present it must have exactly
   * `inputTypes.length` unique non-empty names and the runtime passes the
   * node's input as an OBJECT `{ [portName]: slotValue }` (the explicit
   * slot-to-port mapping named-input capabilities such as money.add and
   * money.subtract consume).
   */
  inputPorts?: readonly string[];
  /**
   * Names of the fields the capability's output envelope carries. Optional:
   * when absent the capability's output is opaque (custom capabilities) and
   * downstream slots receive the whole output. When present with more than
   * one name, every slotted edge out of this node must name its selection
   * via the edge's `fromOutput`; with exactly one name that output is
   * selected deterministically without an explicit edge field.
   */
  outputs?: readonly string[];
  /** Static inputs (literals); kept verbatim in the compiled artifact. */
  staticInputs?: readonly unknown[];
  /** Required capability grants for this node. */
  requiredCapabilities?: readonly CapabilityName[];
}

export interface GraphEdgeDef {
  from: string;
  to: string;
  /**
   * Index of the input slot on `to` this edge feeds. When omitted the edge
   * is a DEPENDENCY-ONLY edge: it enforces ordering (references, fan
   * limits, cycle checks, loop contraction and topological order all see
   * it) but feeds no input slot, so slot validation, duplicate-producer
   * checks and type checks do not apply and the compiled artifact carries
   * the edge without an `inputIndex`.
   */
  inputIndex?: number;
  /**
   * Field of the producer's output envelope that feeds this edge's input
   * slot. Only meaningful on slotted edges. When absent and the producer
   * declares exactly one output, that output is selected; when the producer
   * declares no outputs (custom capabilities) the whole envelope is passed.
   * The producer's `outputs` must include the named field.
   */
  fromOutput?: string;
}

export interface GraphLimits {
  maxNodes: number;
  maxEdges: number;
  maxFanIn: number;
  maxFanOut: number;
  maxLoopIterations: number;
}

export interface CompiledNode {
  id: string;
  op: CapabilityName;
  outputType: string;
  inputTypes: readonly string[];
  /** Slot-to-port mapping; empty when the node consumes a positional array. */
  inputPorts: readonly string[];
  /**
   * Declared output-envelope fields; empty when the capability's output is
   * opaque and downstream slots receive the whole output.
   */
  outputs: readonly string[];
  staticInputs: readonly unknown[];
  requiredCapabilities: readonly CapabilityName[];
  /** Execution order index (0-based) in deterministic topological order. */
  order: number;
}

export interface CompiledGraph {
  /** Topologically ordered nodes; loop bodies keep their internal order. */
  nodes: readonly CompiledNode[];
  edges: readonly GraphEdgeDef[];
  /** Loop metadata; runtime loop execution is not implemented. */
  boundedLoops: readonly BoundedLoop[];
  /**
   * `sha256:`-prefixed hex digest of the canonical JSON of the compiled plan
   * (nodes, edges, boundedLoops, limits and permissions; the hash field cannot include its
   * own value).
   */
  contentHash: string;
  limits: GraphLimits;
  /** The graph's own permission grants, part of the hashed artifact. */
  permissions: readonly string[];
}

export interface CompileInput {
  nodes: readonly GraphNodeDef[];
  edges: readonly GraphEdgeDef[];
  boundedLoops?: readonly BoundedLoop[];
  limits: GraphLimits;
  /** Capability grants in force for this compilation. */
  grantedCapabilities: readonly CapabilityName[];
  /**
   * Graph-level permission grants (the closed vocabulary of
   * schemas/graph.schema.json, e.g. "network-local-model"). Optional and
   * defaults to the empty set: model execution is authorized by the
   * compiled artifact, never by scheduler-wide ambient authority. Every
   * name must be a member of the closed GRAPH_PERMISSIONS set; anything
   * else is rejected with UNKNOWN_PERMISSION before anything is compiled.
   */
  graphPermissions?: readonly string[];
  /**
   * Capability names the deployment knows how to execute. Optional; when
   * omitted, the granted set is treated as the known set (backward
   * compatibility). When supplied, an op or required capability absent from
   * this set is rejected as UNKNOWN_CAPABILITY before any grant check.
   */
  knownCapabilities?: readonly CapabilityName[];
}

export type CompileErrorCode =
  | "LIMIT_NODES"
  | "LIMIT_EDGES"
  | "LIMIT_FAN_IN"
  | "LIMIT_FAN_OUT"
  | "LIMIT_LOOP_ITERATIONS"
  | "DUPLICATE_NODE_ID"
  | "DUPLICATE_INPUT_PRODUCER"
  | "UNKNOWN_REFERENCE"
  | "UNKNOWN_CAPABILITY"
  | "CAPABILITY_NOT_GRANTED"
  | "UNKNOWN_PERMISSION"
  | "TYPE_MISMATCH"
  | "EDGE_INPUT_INDEX_OUT_OF_RANGE"
  | "CYCLE_DETECTED"
  | "AMBIGUOUS_LOOP_CYCLE"
  | "CANONICALIZATION_FAILED"
  | "BOUNDED_LOOP_MALFORMED"
  | "BOUNDED_LOOP_OVERLAP"
  | "INPUT_PORTS_INVALID"
  | "STATIC_INPUT_OVERFLOW"
  | "OUTPUT_SELECT_INVALID"
  | "UNKNOWN_OUTPUT_FIELD"
  | "AMBIGUOUS_OUTPUT";

export class CompileError extends Error {
  constructor(
    public readonly code: CompileErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = "CompileError";
  }
}

// ---------------------------------------------------------------------------

const NODE_ID_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

/**
 * Domain wrapping: the compiler's typed error surface is CompileError, so the
 * shared strict canonical-JSON validator is adapted to it here instead of
 * leaking CanonicalJsonError through the compile API.
 */
function assertCanonicalCompileValue(value: unknown, path: string): void {
  try {
    assertCanonicalJson(value, path);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw new CompileError("CANONICALIZATION_FAILED", error.message);
    }
    throw error;
  }
}

/**
 * Graph limits must be finite non-negative safe integers (maxLoopIterations
 * at least 1) before any comparison is made against them; a NaN, Infinity,
 * float or negative limit would make the bound meaningless (every comparison
 * with NaN is false, silently disabling the limit), so it fails closed here.
 */
function requireNonNegativeLimit(value: number, label: string, code: CompileErrorCode): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CompileError(
      code,
      `limit "${label}" must be a finite non-negative safe integer; got ${String(value)}`,
    );
  }
}

async function contentHash(value: unknown): Promise<string> {
  let json: string;
  try {
    json = canonicalJson(value);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      throw new CompileError("CANONICALIZATION_FAILED", error.message);
    }
    throw error;
  }
  const data = new TextEncoder().encode(json);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex}`;
}

/**
 * In-place deep freeze: every nested container becomes immutable so
 * post-compile mutation (accidental or hostile) cannot reinterpret the plan.
 */
function deepFreeze(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
}

// ---------------------------------------------------------------------------

const LIMIT_KEYS: readonly string[] = [
  "maxNodes",
  "maxEdges",
  "maxFanIn",
  "maxFanOut",
  "maxLoopIterations",
];

/**
 * Exact limits shape: a plain (non-Proxy, Object.prototype or null
 * prototype) object whose own data properties are EXACTLY the five known
 * limit keys — no missing key, no extra key, no symbol key, no accessor.
 * Rejected before a single value is read, so a hostile getter or Proxy
 * trap can never observe the limit walk, and the artifact's `limits`
 * block is always the exact canonical runtime shape (the artifact clones
 * `limits` verbatim, so a laxer shape here would flow into the compiled
 * plan and fail the runtime's own shape validation there instead).
 */
function assertExactLimitsShape(limits: unknown): asserts limits is GraphLimits {
  if (limits === null || typeof limits !== "object") {
    throw new CompileError("CANONICALIZATION_FAILED", "limits must be an object");
  }
  if (types.isProxy(limits)) {
    throw new CompileError("CANONICALIZATION_FAILED", "limits must not be a Proxy");
  }
  const proto = Object.getPrototypeOf(limits);
  if (proto !== Object.prototype && proto !== null) {
    throw new CompileError("CANONICALIZATION_FAILED", "limits must be a plain object");
  }
  for (const name of Object.getOwnPropertyNames(limits)) {
    if (!LIMIT_KEYS.includes(name)) {
      throw new CompileError("CANONICALIZATION_FAILED", `limits has unknown property "${name}"`);
    }
  }
  for (const key of LIMIT_KEYS) {
    const d = Object.getOwnPropertyDescriptor(limits, key);
    if (d === undefined) {
      throw new CompileError("CANONICALIZATION_FAILED", `limits is missing "${key}"`);
    }
    if (d.get !== undefined || d.set !== undefined || !("value" in d)) {
      throw new CompileError("CANONICALIZATION_FAILED", `limits.${key} must be a data property`);
    }
    if (!d.enumerable) {
      throw new CompileError("CANONICALIZATION_FAILED", `limits.${key} must be enumerable`);
    }
  }
  if (Object.getOwnPropertySymbols(limits).length > 0) {
    throw new CompileError("CANONICALIZATION_FAILED", "limits must not have symbol keys");
  }
}

export async function compileGraph(input: CompileInput): Promise<CompiledGraph> {
  assertExactLimitsShape(input.limits);
  const { nodes, edges, limits, grantedCapabilities } = input;
  const grants = new Set(grantedCapabilities);
  // The graph's own permission grants: validated against the closed
  // vocabulary, deduplicated and sorted so the artifact's authorization
  // surface is canonical and therefore part of its content hash.
  const permissions: string[] = [];
  for (const p of input.graphPermissions ?? []) {
    if (typeof p !== "string" || !GRAPH_PERMISSIONS.includes(p as PersistedPermission)) {
      throw new CompileError(
        "UNKNOWN_PERMISSION",
        `graph permission "${String(p)}" is not in the closed permission vocabulary`,
      );
    }
    if (!permissions.includes(p)) permissions.push(p);
  }
  permissions.sort();
  // The known set defaults to the granted set so callers that never pass
  // knownCapabilities keep the previous behavior exactly.
  const known = new Set(input.knownCapabilities ?? grantedCapabilities);

  // Limits first, and their validity before their values: a malformed limit
  // is rejected with a typed error before it can be compared against anything.
  requireNonNegativeLimit(limits.maxNodes, "maxNodes", "LIMIT_NODES");
  requireNonNegativeLimit(limits.maxEdges, "maxEdges", "LIMIT_EDGES");
  requireNonNegativeLimit(limits.maxFanIn, "maxFanIn", "LIMIT_FAN_IN");
  requireNonNegativeLimit(limits.maxFanOut, "maxFanOut", "LIMIT_FAN_OUT");
  if (!Number.isSafeInteger(limits.maxLoopIterations) || limits.maxLoopIterations < 1) {
    throw new CompileError(
      "LIMIT_LOOP_ITERATIONS",
      `limit "maxLoopIterations" must be a finite safe integer >= 1; got ${String(
        limits.maxLoopIterations,
      )}`,
    );
  }

  // Global bounds: a caller may not declare limits above the deployment-wide
  // maximums in src/domain/limits.ts. Checked on the DECLARED values, before
  // any graph processing: an over-bound declaration is rejected even when the
  // graph itself is empty. (Fan-in/fan-out have no global bound defined, so
  // only the caller's own maxFanIn/maxFanOut apply.)
  if (limits.maxNodes > GLOBAL_LIMIT_BOUNDS.maxUnits) {
    throw new CompileError(
      "LIMIT_NODES",
      `declared maxNodes ${limits.maxNodes} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxUnits}`,
    );
  }
  if (limits.maxEdges > GLOBAL_LIMIT_BOUNDS.maxEdges) {
    throw new CompileError(
      "LIMIT_EDGES",
      `declared maxEdges ${limits.maxEdges} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxEdges}`,
    );
  }
  if (limits.maxLoopIterations > GLOBAL_LIMIT_BOUNDS.maxLoopIterations) {
    throw new CompileError(
      "LIMIT_LOOP_ITERATIONS",
      `declared maxLoopIterations ${limits.maxLoopIterations} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxLoopIterations}`,
    );
  }

  // Limits first: an over-limit graph is rejected before any semantic work.
  if (nodes.length > limits.maxNodes) {
    throw new CompileError(
      "LIMIT_NODES",
      `graph declares ${nodes.length} nodes; limit is ${limits.maxNodes}`,
    );
  }
  if (edges.length > limits.maxEdges) {
    throw new CompileError(
      "LIMIT_EDGES",
      `graph declares ${edges.length} edges; limit is ${limits.maxEdges}`,
    );
  }

  // Nodes: uniqueness and id shape.
  const byId = new Map<string, GraphNodeDef>();
  for (const n of nodes) {
    // Every compiled node must satisfy the runtime lowering's shape rules,
    // so the compiler enforces them here rather than letting compile output
    // fail later at execution time.
    if (n.staticInputs !== undefined && n.staticInputs.length > n.inputTypes.length) {
      throw new CompileError(
        "STATIC_INPUT_OVERFLOW",
        `node "${n.id}" has ${n.staticInputs.length} static inputs but only ` +
          `${n.inputTypes.length} input slots`,
      );
    }
    if (n.outputs !== undefined) {
      if (
        !Array.isArray(n.outputs) ||
        n.outputs.length === 0 ||
        n.outputs.some((o) => typeof o !== "string" || o.length === 0) ||
        new Set(n.outputs).size !== n.outputs.length
      ) {
        throw new CompileError(
          "OUTPUT_SELECT_INVALID",
          `node "${n.id}" outputs must be a non-empty array of unique non-empty strings when present`,
        );
      }
    }
    if (n.inputPorts !== undefined) {
      if (
        !Array.isArray(n.inputPorts) ||
        n.inputPorts.length !== n.inputTypes.length ||
        n.inputPorts.some((p) => typeof p !== "string" || p.length === 0) ||
        new Set(n.inputPorts).size !== n.inputPorts.length
      ) {
        throw new CompileError(
          "INPUT_PORTS_INVALID",
          `node "${n.id}" inputPorts must be exactly ${n.inputTypes.length} unique ` +
            "non-empty strings (one per input slot)",
        );
      }
    }
    if (n.staticInputs !== undefined) {
      n.staticInputs.forEach((s, i) =>
        assertCanonicalCompileValue(s, `node "${n.id}" staticInputs[${i}]`),
      );
    }
    if (!NODE_ID_RE.test(n.id)) {
      throw new CompileError("UNKNOWN_REFERENCE", `malformed node id "${n.id}"`);
    }
    if (byId.has(n.id)) {
      throw new CompileError("DUPLICATE_NODE_ID", `duplicate node id "${n.id}"`);
    }
    byId.set(n.id, n);
  }

  // Capability checks: op names must be known capabilities and granted.
  for (const n of nodes) {
    if (input.knownCapabilities !== undefined && !known.has(n.op)) {
      throw new CompileError(
        "UNKNOWN_CAPABILITY",
        `node "${n.id}" requires capability "${n.op}" which is not a known capability`,
      );
    }
    if (!grants.has(n.op)) {
      throw new CompileError(
        n.op.length === 0 ? "UNKNOWN_CAPABILITY" : "CAPABILITY_NOT_GRANTED",
        `node "${n.id}" requires capability "${n.op}" which is not granted`,
      );
    }
    for (const cap of n.requiredCapabilities ?? []) {
      if (!known.has(cap)) {
        throw new CompileError(
          "UNKNOWN_CAPABILITY",
          `node "${n.id}" requires capability "${cap}" which is not a known capability`,
        );
      }
      if (!grants.has(cap)) {
        throw new CompileError(
          "CAPABILITY_NOT_GRANTED",
          `node "${n.id}" requires capability "${cap}" which is not granted`,
        );
      }
    }
  }

  // Edges: references, slot ranges, fan limits, type compatibility. A
  // dependency-only edge (no inputIndex) participates in reference
  // validation, fan limits, cycle detection and ordering but feeds no
  // slot: it never pretends to occupy an input position, so no slot,
  // duplicate-producer or type check runs for it.
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  // One producer per consumer input slot: two edges feeding the same
  // (to, inputIndex) would make the slot's value ordering-dependent and
  // break determinism, so the second and later producers are rejected.
  const slotProducer = new Map<string, string>();
  for (const e of edges) {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) {
      const missing = !from ? e.from : e.to;
      throw new CompileError("UNKNOWN_REFERENCE", `edge references unknown node "${missing}"`);
    }
    if (e.inputIndex === undefined) {
      if (e.fromOutput !== undefined) {
        throw new CompileError(
          "OUTPUT_SELECT_INVALID",
          `edge ${e.from}->${e.to} is dependency-only and cannot select an output field`,
        );
      }
      // Dependency-only edge: ordering constraint only. It still counts
      // toward fan-in/fan-out so the declared fan bounds are honest.
      fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
      fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + 1);
      continue;
    }
    // The slot index must be a finite non-negative safe integer before it is
    // used anywhere: a NaN or fraction would poison the duplicate-slot key
    // and slip past the range comparison below (every comparison with NaN is
    // false), silently corrupting the plan's input wiring.
    if (!Number.isSafeInteger(e.inputIndex) || e.inputIndex < 0) {
      throw new CompileError(
        "EDGE_INPUT_INDEX_OUT_OF_RANGE",
        `edge ${e.from}->${e.to} targets input slot ${String(
          e.inputIndex,
        )}, which is not a finite non-negative safe integer`,
      );
    }
    const slotKey = `${e.to}\u0000${e.inputIndex}`;
    const existing = slotProducer.get(slotKey);
    if (existing !== undefined) {
      throw new CompileError(
        "DUPLICATE_INPUT_PRODUCER",
        `edge ${e.from}->${e.to} targets input slot ${e.inputIndex}, already fed by edge ${existing}->${e.to}`,
      );
    }
    slotProducer.set(slotKey, e.from);
    if (e.inputIndex < 0 || e.inputIndex >= to.inputTypes.length) {
      throw new CompileError(
        "EDGE_INPUT_INDEX_OUT_OF_RANGE",
        `edge ${e.from}->${e.to} targets input slot ${e.inputIndex}, node accepts ${to.inputTypes.length}`,
      );
    }
    if (from.outputType !== to.inputTypes[e.inputIndex]) {
      throw new CompileError(
        "TYPE_MISMATCH",
        `edge ${e.from}->${e.to} slot ${e.inputIndex}: producer emits "${from.outputType}", slot expects "${to.inputTypes[e.inputIndex]}"`,
      );
    }
    // Deterministic output selection: a producer that declares named
    // outputs must have its envelope field picked by the edge (or, when it
    // declares exactly one, that field is selected implicitly). A producer
    // with no declared outputs (custom capability) passes its whole
    // envelope; naming a field against it is a compile error, not a
    // runtime surprise.
    if (e.fromOutput !== undefined) {
      if (typeof e.fromOutput !== "string" || e.fromOutput.length === 0) {
        throw new CompileError(
          "OUTPUT_SELECT_INVALID",
          `edge ${e.from}->${e.to} fromOutput must be a non-empty string when present`,
        );
      }
      if (from.outputs === undefined) {
        throw new CompileError(
          "UNKNOWN_OUTPUT_FIELD",
          `edge ${e.from}->${e.to} selects output "${e.fromOutput}" but producer "${e.from}" ` +
            "declares no outputs; its whole envelope is passed to consumers",
        );
      }
      if (!from.outputs.includes(e.fromOutput)) {
        throw new CompileError(
          "UNKNOWN_OUTPUT_FIELD",
          `edge ${e.from}->${e.to} selects output "${e.fromOutput}" which producer "${e.from}" ` +
            `does not declare (declared: ${from.outputs.join(", ")})`,
        );
      }
    } else if (from.outputs !== undefined && from.outputs.length > 1) {
      throw new CompileError(
        "AMBIGUOUS_OUTPUT",
        `edge ${e.from}->${e.to} slot ${e.inputIndex} names no output but producer "${e.from}" ` +
          `declares ${from.outputs.length} (${from.outputs.join(", ")}); one must be named`,
      );
    }
    fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
    fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + 1);
  }
  for (const [id, count] of fanIn) {
    if (count > limits.maxFanIn) {
      throw new CompileError(
        "LIMIT_FAN_IN",
        `node "${id}" has fan-in ${count}; limit is ${limits.maxFanIn}`,
      );
    }
  }
  for (const [id, count] of fanOut) {
    if (count > limits.maxFanOut) {
      throw new CompileError(
        "LIMIT_FAN_OUT",
        `node "${id}" has fan-out ${count}; limit is ${limits.maxFanOut}`,
      );
    }
  }

  // Bounded loops: validate shape, then compile in two layers. Each declared
  // loop becomes one supernode in the outer topological order; inside each
  // loop, body nodes keep a deterministic topological order over their
  // non-feedback internal dependencies. Because the graph format has no
  // explicit feedback-edge marker, an internal cycle is rejected as
  // ambiguous rather than resolved by deleting internal edges.
  //
  // Per-loop validation: each loop is checked independently. A node may
  // belong to at most one loop; overlapping bodies or a node repeated within
  // one body would make "internal edge" ill-defined and could hide a cycle
  // that crosses loop boundaries.
  const loopIndexOf = new Map<string, number>();
  for (const loop of input.boundedLoops ?? []) {
    if (
      !Number.isInteger(loop.maxIterations) ||
      loop.maxIterations < 1 ||
      loop.maxIterations > limits.maxLoopIterations ||
      loop.bodyNodeIds.length === 0 ||
      !loop.bodyNodeIds.includes(loop.conditionNodeId)
    ) {
      throw new CompileError(
        "BOUNDED_LOOP_MALFORMED",
        `bounded loop (condition "${loop.conditionNodeId}") is malformed or exceeds maxLoopIterations ${limits.maxLoopIterations}`,
      );
    }
    if (new Set(loop.bodyNodeIds).size !== loop.bodyNodeIds.length) {
      throw new CompileError(
        "BOUNDED_LOOP_MALFORMED",
        `bounded loop (condition "${loop.conditionNodeId}") repeats a node in its body`,
      );
    }
    for (const id of loop.bodyNodeIds) {
      if (!byId.has(id)) {
        throw new CompileError("UNKNOWN_REFERENCE", `bounded loop references unknown node "${id}"`);
      }
      const existing = loopIndexOf.get(id);
      if (existing !== undefined) {
        throw new CompileError(
          "BOUNDED_LOOP_OVERLAP",
          `node "${id}" belongs to more than one bounded loop (loops ${existing} and ${input.boundedLoops!.indexOf(
            loop,
          )}); overlapping loop bodies are rejected`,
        );
      }
      loopIndexOf.set(id, input.boundedLoops!.indexOf(loop));
    }
  }

  const loops = input.boundedLoops ?? [];

  // Iteration feedback: a DEPENDENCY-ONLY edge from a loop's condition node
  // to another body node is the loop's re-entry into its body for the next
  // iteration, not an ordering dependency -- a persisted loop legitimately
  // declares `condition -> body` as its continue signal. Such an edge is
  // excluded from the internal topological sort (and it never appears in
  // the outer contraction, since both endpoints share one supernode) and
  // is retained in the compiled artifact. Slotted edges from the condition
  // node are ordinary ordering dependencies; only dependency-only edges
  // are feedback.
  // The iteration-feedback exemption is UNIQUE per loop: exactly one
  // dependency-only edge out of the condition node, to a DIFFERENT body
  // node, is the loop's re-entry signal. A condition SELF edge is a cycle,
  // not feedback, and more than one feedback edge makes the iteration order
  // ambiguous -- both are rejected here instead of being silently excused
  // from cycle detection.
  const feedbackEdges = new Map<number, GraphEdgeDef>();
  for (let i = 0; i < loops.length; i++) {
    const cond = loops[i]!.conditionNodeId;
    const candidates = edges.filter(
      (e) =>
        e.inputIndex === undefined &&
        e.from === cond &&
        e.to !== cond &&
        loopIndexOf.get(e.from) === i &&
        loopIndexOf.get(e.to) === i,
    );
    if (candidates.length > 1) {
      throw new CompileError(
        "AMBIGUOUS_LOOP_CYCLE",
        `bounded loop (condition "${cond}") declares ${candidates.length} iteration ` +
          "feedback edges; the re-entry edge must be unique, so the iteration order is ambiguous",
      );
    }
    if (candidates.length === 1) feedbackEdges.set(i, candidates[0]!);
  }
  const isIterationFeedback = (e: GraphEdgeDef): boolean =>
    [...feedbackEdges.values()].some((f) => f === e);

  // Supernode keys: plain nodes keep their id; a loop gets a key no valid
  // node id can use ("#" is outside NODE_ID_RE).
  const loopKey = (index: number): string => `#loop${index}`;
  const supernodeOf = (id: string): string => {
    const l = loopIndexOf.get(id);
    return l === undefined ? id : loopKey(l);
  };

  // Cross-boundary edges contract to edges between supernodes. A plain-node
  // self-edge (from === to, node not in any loop) is a cycle: it is RETAINED
  // here so the outer topological pass reports it as CYCLE_DETECTED, not
  // silently dropped. Only edges whose endpoints both belong to the same
  // declared loop are removed; those are the loop's internal edges, handled
  // in the loop's own pass.
  const crossEdges = edges
    .filter((e) => {
      if (isIterationFeedback(e)) return false;
      if (e.from === e.to && loopIndexOf.get(e.from) === undefined) return true;
      return supernodeOf(e.from) !== supernodeOf(e.to);
    })
    .map((e) => ({ from: supernodeOf(e.from), to: supernodeOf(e.to) }));

  // Deterministic sort key per supernode: plain nodes sort by id; a loop
  // sorts by its lexicographically smallest body node id. Bodies are
  // disjoint, so keys are unique.
  const sortKey = new Map<string, string>();
  for (const id of byId.keys()) {
    if (!loopIndexOf.has(id)) sortKey.set(id, id);
  }
  loops.forEach((loop, i) => {
    sortKey.set(loopKey(i), [...loop.bodyNodeIds].sort()[0]!);
  });
  const bySortKey = (a: string, b: string): number =>
    sortKey.get(a)!.localeCompare(sortKey.get(b)!) || a.localeCompare(b);

  // Outer topological order (Kahn) over the contracted graph. A cycle here
  // crosses at least one loop boundary (or spans plain nodes) and is fatal.
  const inDegree = new Map<string, number>();
  for (const key of sortKey.keys()) inDegree.set(key, 0);
  for (const ce of crossEdges) {
    inDegree.set(ce.to, (inDegree.get(ce.to) ?? 0) + 1);
  }
  const ready = [...sortKey.keys()].filter((k) => (inDegree.get(k) ?? 0) === 0).sort(bySortKey);
  const outerSequence: string[] = [];
  while (ready.length > 0) {
    const key = ready.shift()!;
    outerSequence.push(key);
    for (const ce of crossEdges) {
      if (ce.from !== key) continue;
      const d = (inDegree.get(ce.to) ?? 0) - 1;
      inDegree.set(ce.to, d);
      if (d === 0) {
        ready.push(ce.to);
        ready.sort(bySortKey);
      }
    }
  }
  if (outerSequence.length !== sortKey.size) {
    throw new CompileError(
      "CYCLE_DETECTED",
      "graph contains a cycle crossing a bounded-loop boundary (outside any single loop body)",
    );
  }

  // Internal order per loop: topological over that loop's internal edges,
  // deterministic by node id. An internal cycle is ambiguous (the only
  // feedback marker recognized is the condition node's dependency-only
  // re-entry edge) and is rejected instead of guessed at.
  const internalOrder = new Map<number, string[]>();
  for (let i = 0; i < loops.length; i++) {
    const members = new Set(loops[i]!.bodyNodeIds);
    const internalEdges = edges.filter(
      (e) =>
        members.has(e.from) &&
        members.has(e.to) &&
        // The condition node's dependency-only re-entry is iteration
        // feedback, not an ordering dependency (see isIterationFeedback).
        !isIterationFeedback(e),
    );
    const deg = new Map<string, number>();
    for (const id of loops[i]!.bodyNodeIds) deg.set(id, 0);
    for (const e of internalEdges) deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
    const queue = loops[i]!.bodyNodeIds.filter((id) => (deg.get(id) ?? 0) === 0).sort();
    const sequence: string[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      sequence.push(id);
      for (const e of internalEdges) {
        if (e.from !== id) continue;
        const d = (deg.get(e.to) ?? 0) - 1;
        deg.set(e.to, d);
        if (d === 0) {
          queue.push(e.to);
          queue.sort();
        }
      }
    }
    if (sequence.length !== loops[i]!.bodyNodeIds.length) {
      throw new CompileError(
        "AMBIGUOUS_LOOP_CYCLE",
        `bounded loop (condition "${loops[i]!.conditionNodeId}") contains an internal cycle; ` +
          "without an explicit feedback-edge marker the iteration order is ambiguous, so the loop is rejected",
      );
    }
    internalOrder.set(i, sequence);
  }

  // Expand the outer sequence: plain nodes pass through; a loop supernode
  // expands to its deterministic internal topological order.
  const order: string[] = [];
  for (const key of outerSequence) {
    if (!key.startsWith("#loop")) {
      order.push(key);
      continue;
    }
    order.push(...internalOrder.get(Number(key.slice(5)))!);
  }

  const orderIndex = new Map(order.map((id, i) => [id, i]));
  const compiledNodes: CompiledNode[] = nodes
    .map((n) => ({
      id: n.id,
      op: n.op,
      outputType: n.outputType,
      inputTypes: n.inputTypes,
      inputPorts: n.inputPorts !== undefined ? [...n.inputPorts] : [],
      outputs: n.outputs !== undefined ? [...n.outputs] : [],
      // Cloned but deliberately NOT frozen: the assembled artifact is
      // validated before the final deepFreeze, and the validator rejects
      // non-writable containers.
      staticInputs: structuredClone(n.staticInputs ?? []),
      requiredCapabilities: [...(n.requiredCapabilities ?? []), n.op].sort(),
      order: orderIndex.get(n.id)!,
    }))
    .sort((a, b) => a.order - b.order);

  // Assembled unfrozen first: the strict canonical validator rejects frozen
  // (non-writable) containers, so the plan is validated and hashed as plain
  // structure and only the final returned object is deep-frozen.
  const artifact = {
    nodes: structuredClone(compiledNodes),
    edges: structuredClone(
      edges
        // Dependency-only edges are stored WITHOUT an inputIndex key: an
        // explicit `undefined` value is not canonical JSON and would be
        // silently dropped by ordinary JSON, so the distinction lives in
        // the key's absence.
        .map((e) =>
          e.inputIndex === undefined
            ? { from: e.from, to: e.to }
            : e.fromOutput === undefined
              ? { from: e.from, to: e.to, inputIndex: e.inputIndex }
              : {
                  from: e.from,
                  to: e.to,
                  inputIndex: e.inputIndex,
                  fromOutput: e.fromOutput,
                },
        )
        .sort(
          (a, b) =>
            a.from.localeCompare(b.from) ||
            a.to.localeCompare(b.to) ||
            (a.inputIndex === undefined ? 1 : 0) - (b.inputIndex === undefined ? 1 : 0) ||
            (a.inputIndex ?? 0) - (b.inputIndex ?? 0) ||
            (a.fromOutput ?? "").localeCompare(b.fromOutput ?? ""),
        ),
    ),
    boundedLoops: structuredClone(
      [...(input.boundedLoops ?? [])].sort((a, b) =>
        a.conditionNodeId.localeCompare(b.conditionNodeId),
      ),
    ),
    // limits is caller-owned data and is cloned like the rest.
    limits: structuredClone(limits),
    // The graph's own permission grants: part of the hashed artifact, so
    // the authorization surface travels with (and is tamper-checked by)
    // the content hash.
    permissions: structuredClone(permissions),
  };
  // Fail closed before hashing: nothing in the compiled artifact may be
  // silently dropped or coerced by canonical serialization.
  assertCanonicalCompileValue(artifact, "compiled artifact");
  const compiled: CompiledGraph = { ...artifact, contentHash: await contentHash(artifact) };
  // Freeze the complete final returned object, including the contentHash.
  deepFreeze(compiled);
  return compiled;
}
