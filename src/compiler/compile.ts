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
 *
 * Failure is fail-closed: one CompileError with a machine-readable code and
 * human detail, first offending element reported.
 */

import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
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
  /** Static inputs (literals); kept verbatim in the compiled artifact. */
  staticInputs?: readonly unknown[];
  /** Required capability grants for this node. */
  requiredCapabilities?: readonly CapabilityName[];
}

export interface GraphEdgeDef {
  from: string;
  to: string;
  /** Index of the input slot on `to` this edge feeds. */
  inputIndex: number;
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
   * (nodes, edges, boundedLoops and limits; the hash field cannot include its
   * own value).
   */
  contentHash: string;
  limits: GraphLimits;
}

export interface CompileInput {
  nodes: readonly GraphNodeDef[];
  edges: readonly GraphEdgeDef[];
  boundedLoops?: readonly BoundedLoop[];
  limits: GraphLimits;
  /** Capability grants in force for this compilation. */
  grantedCapabilities: readonly CapabilityName[];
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
  | "TYPE_MISMATCH"
  | "EDGE_INPUT_INDEX_OUT_OF_RANGE"
  | "CYCLE_DETECTED"
  | "AMBIGUOUS_LOOP_CYCLE"
  | "CANONICALIZATION_FAILED"
  | "BOUNDED_LOOP_MALFORMED"
  | "BOUNDED_LOOP_OVERLAP";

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

export async function compileGraph(input: CompileInput): Promise<CompiledGraph> {
  const { nodes, edges, limits, grantedCapabilities } = input;
  const grants = new Set(grantedCapabilities);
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

  // Edges: references, slot ranges, fan limits, type compatibility.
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
  // deterministic by node id. An internal cycle is ambiguous (no explicit
  // feedback-edge marker exists) and is rejected instead of guessed at.
  const internalOrder = new Map<number, string[]>();
  for (let i = 0; i < loops.length; i++) {
    const members = new Set(loops[i]!.bodyNodeIds);
    const internalEdges = edges.filter((e) => members.has(e.from) && members.has(e.to));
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
      [...edges].sort(
        (a, b) =>
          a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.inputIndex - b.inputIndex,
      ),
    ),
    boundedLoops: structuredClone(
      [...(input.boundedLoops ?? [])].sort((a, b) =>
        a.conditionNodeId.localeCompare(b.conditionNodeId),
      ),
    ),
    // limits is caller-owned data and is cloned like the rest.
    limits: structuredClone(limits),
  };
  // Fail closed before hashing: nothing in the compiled artifact may be
  // silently dropped or coerced by canonical serialization.
  assertCanonicalCompileValue(artifact, "compiled artifact");
  const compiled: CompiledGraph = { ...artifact, contentHash: await contentHash(artifact) };
  // Freeze the complete final returned object, including the contentHash.
  deepFreeze(compiled);
  return compiled;
}
