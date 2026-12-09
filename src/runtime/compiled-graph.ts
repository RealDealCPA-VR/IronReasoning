/**
 * Lowering a CompiledGraph (src/compiler) onto the runtime.
 *
 * `compiledGraphToRuntimeGraph` is the supported execution path for a
 * compiled, non-loop DAG: it validates the artifact fail-closed, derives the
 * scheduler's RuntimeGraph (dependency edges of every kind, so ordering is
 * enforced without injecting values), and returns the per-node slot wiring
 * the Scheduler uses to assemble capability inputs.
 *
 * Hostile artifacts fail closed before any behavior can execute: the
 * artifact is first brand-checked for Proxy, then validated and copied
 * through the shared descriptor-safe canonical snapshot
 * (src/shared/canonical-json.ts). Every accessor, function-valued field,
 * symbol key, non-plain prototype and Proxy anywhere in the artifact is
 * rejected at that step, before a single property of the artifact is read
 * any other way. All subsequent validation, hashing and lowering read ONLY
 * the inert null-prototype snapshot, never the caller's object, so no
 * getter, trap or inherited behavior can execute whether the artifact is
 * accepted or rejected. The canonical contentHash is verified against the
 * snapshot before the lowered runtime graph is built: content whose hash
 * does not verify is refused, not executed.
 *
 * Enforced during lowering, before any traversal of the content: the actual
 * node count <= limits.maxNodes, the actual edge count <= limits.maxEdges,
 * and the actual per-node fan-in/fan-out <= the declared limits.
 *
 * Between the top-level Proxy brand check and the full snapshot sits a
 * descriptor-safe bounded PREFLIGHT: using only own data descriptors (so no
 * getter, trap or conversion hook ever executes) it first compares the
 * ACTUAL nodes/edges array lengths against the declared limits and the
 * documented global bounds — rejecting an oversized artifact before a single
 * element is copied or traversed — and then walks the whole artifact
 * iteratively under explicit safe bounds on nesting depth, container count
 * and property count (and per-container size), rejecting accessors, symbol
 * keys, functions, symbols, bigints, Proxies, non-plain prototypes and
 * non-enumerable properties it meets. Hostile content that is enormous or
 * deeply nested is therefore refused without unbounded CPU, memory or
 * stack: the full canonical snapshot never runs on it.
 *
 * Capability input is deterministic: an ARRAY of input slots with exactly
 * `inputTypes.length` positions. Slot i starts as `staticInputs[i]` (static
 * inputs are positional; use null for a slot a predecessor feeds), then any
 * slotted edge `producer -> (this node, slot i)` overwrites slot i with the
 * producer's output: the whole envelope when the producer declares no
 * outputs (custom capabilities), or exactly the envelope field named by the
 * edge's `fromOutput` — or, when the edge names none and the producer
 * declares exactly one output, that field. Dependency-only edges carry no
 * slot and never inject a value. Bounded loops are refused: loop runtime is
 * not implemented.
 */

import { types } from "node:util";
import type { CompiledGraph, CompiledNode, GraphEdgeDef } from "../compiler/compile.js";
import { verifyArtifactContentHash } from "../artifacts/hashes.js";
import { canonicalSnapshot, CanonicalJsonError } from "../shared/canonical-json.js";
import { GLOBAL_LIMIT_BOUNDS } from "../domain/limits.js";
import { GRAPH_PERMISSIONS } from "../domain/permissions.js";
import type { PersistedPermission } from "../domain/persisted.js";
import type { RuntimeGraph, RuntimeNode } from "./scheduler.js";

/** Raised when a compiled artifact cannot be executed honestly. */
export class CompiledGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompiledGraphError";
  }
}

/** One producer feeding one input slot of one consumer node. */
export interface CompiledSlotEdge {
  readonly producer: string;
  readonly slot: number;
  /**
   * Field of the producer's output envelope feeding this slot, when the
   * producer declares named outputs. Undefined when the whole envelope is
   * passed (custom capabilities).
   */
  readonly fromOutput?: string;
}

export interface CompiledRuntimeGraph {
  /** The scheduler graph: every compiled edge becomes a dependsOn entry. */
  readonly graph: RuntimeGraph;
  /** Consumer node id -> its slotted producers. */
  readonly slotEdges: ReadonlyMap<string, readonly CompiledSlotEdge[]>;
  /** Consumer node id -> its compiled node (inputTypes, staticInputs). */
  readonly nodeById: ReadonlyMap<string, CompiledNode>;
  /**
   * The artifact's own permission grants (closed vocabulary). Authoritative
   * for the run: an absent field (legacy artifact) is the empty set, which
   * grants nothing — model execution fails closed.
   */
  readonly permissions: readonly string[];
}

const HASH_RE = /^sha256:[0-9a-f]{64}$/;

/** A finite non-negative safe integer. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(message: string): never {
  throw new CompiledGraphError(message);
}

/** Preflight bounds. Depth is far above any legitimate artifact's nesting;
 * container/property budgets are far above the largest legitimate artifact
 * (10,000 nodes x ~8 fields + 50,000 edges x ~4 fields) but hard-cap the
 * work of the walk. */
const PREFLIGHT_MAX_DEPTH = 64;
const PREFLIGHT_MAX_CONTAINERS = 250_000;
const PREFLIGHT_MAX_PROPERTIES = 1_000_000;
const PREFLIGHT_MAX_PROPERTIES_PER_CONTAINER = 100_000;

/** Own data-descriptor value of `key`, or undefined when it is absent or
 * not a plain data property. Never invokes an accessor. */
function ownDataValue(container: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(container, key);
  return d !== undefined && d.get === undefined && d.set === undefined && "value" in d
    ? d.value
    : undefined;
}

/** The safe-integer `length` of a real (non-Proxy) array, else undefined. */
function preflightArrayLength(value: unknown): number | undefined {
  if (!Array.isArray(value) || types.isProxy(value)) return undefined;
  const len = ownDataValue(value, "length");
  return typeof len === "number" && Number.isSafeInteger(len) ? len : undefined;
}

/**
 * Descriptor-safe bounded preflight. Runs AFTER the top-level Proxy brand
 * check and BEFORE the full canonical snapshot. It (1) rejects actual
 * node/edge counts over the declared limits and the global bounds, reading
 * the declared limits descriptor-wise and skipping the comparison when they
 * are not plain numbers (the full validation reports that), and (2) walks
 * the artifact iteratively — no recursion, so no stack blowup — under the
 * preflight bounds, rejecting noncanonical containers and values it meets.
 * Only own data descriptors are read; no hook can execute.
 */
function preflightBoundedArtifact(artifact: object): void {
  // Count rejection BEFORE any traversal or copy.
  const limits = ownDataValue(artifact, "limits");
  if (limits !== null && typeof limits === "object" && !types.isProxy(limits)) {
    const declaredNodes = ownDataValue(limits as object, "maxNodes");
    const declaredEdges = ownDataValue(limits as object, "maxEdges");
    const nodesLen = preflightArrayLength(ownDataValue(artifact, "nodes"));
    const edgesLen = preflightArrayLength(ownDataValue(artifact, "edges"));
    if (nodesLen !== undefined) {
      if (typeof declaredNodes === "number" && nodesLen > declaredNodes) {
        fail(
          `compiled artifact has ${nodesLen} nodes; limits.maxNodes is ` +
            `${String(declaredNodes)}`,
        );
      }
      if (nodesLen > GLOBAL_LIMIT_BOUNDS.maxUnits) {
        fail(
          `compiled artifact has ${nodesLen} nodes, over the global bound ` +
            `${GLOBAL_LIMIT_BOUNDS.maxUnits}`,
        );
      }
    }
    if (edgesLen !== undefined) {
      if (typeof declaredEdges === "number" && edgesLen > declaredEdges) {
        fail(
          `compiled artifact has ${edgesLen} edges; limits.maxEdges is ` +
            `${String(declaredEdges)}`,
        );
      }
      if (edgesLen > GLOBAL_LIMIT_BOUNDS.maxEdges) {
        fail(
          `compiled artifact has ${edgesLen} edges, over the global bound ` +
            `${GLOBAL_LIMIT_BOUNDS.maxEdges}`,
        );
      }
    }
  }

  // Iterative bounded walk of the whole artifact: no recursion, so hostile
  // nesting cannot overflow the stack before the depth bound fires.
  const stack: Array<{ value: object; depth: number }> = [{ value: artifact, depth: 0 }];
  let containers = 0;
  let properties = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > PREFLIGHT_MAX_DEPTH) {
      fail(`compiled artifact nesting exceeds the safe depth bound of ${PREFLIGHT_MAX_DEPTH}`);
    }
    if (types.isProxy(value)) fail("compiled artifact contains a Proxy");
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      fail("compiled artifact contains a non-plain object or array");
    }
    if (++containers > PREFLIGHT_MAX_CONTAINERS) {
      fail(`compiled artifact exceeds the safe bound of ${PREFLIGHT_MAX_CONTAINERS} containers`);
    }
    const names = Object.getOwnPropertyNames(value);
    if (names.length > PREFLIGHT_MAX_PROPERTIES_PER_CONTAINER) {
      fail(
        `compiled artifact contains a container with ${names.length} own properties, ` +
          `over the safe bound of ${PREFLIGHT_MAX_PROPERTIES_PER_CONTAINER}`,
      );
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      fail("compiled artifact contains a symbol-keyed property");
    }
    const isArr = Array.isArray(value);
    for (const name of names) {
      if (isArr && name === "length") continue;
      if (++properties > PREFLIGHT_MAX_PROPERTIES) {
        fail(`compiled artifact exceeds the safe bound of ${PREFLIGHT_MAX_PROPERTIES} properties`);
      }
      const d = Object.getOwnPropertyDescriptor(value, name)!;
      if (d.get !== undefined || d.set !== undefined) {
        fail(`compiled artifact contains an accessor property '${name}'`);
      }
      if (!d.enumerable) {
        fail(`compiled artifact contains a non-enumerable own property '${name}'`);
      }
      const child = d.value;
      if (child === null) continue;
      const t = typeof child;
      if (t === "object") {
        stack.push({ value: child as object, depth: depth + 1 });
      } else if (t === "function" || t === "symbol" || t === "bigint") {
        fail(`compiled artifact contains a ${t}-valued property '${name}'`);
      }
      // Scalars (string/number/boolean/undefined) are left to the full
      // snapshot's canonical validation.
    }
  }
}

/** Canonical-hash verification that reports uncanonicalizable content as a
 * CompiledGraphError instead of a CanonicalJsonError. */
function verifyArtifactContentHashAllowFrozen(
  artifact: object,
): ReturnType<typeof verifyArtifactContentHash> {
  try {
    return verifyArtifactContentHash(artifact, { allowFrozen: true });
  } catch (err) {
    fail(
      `compiled artifact content could not be canonicalized for hashing: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Validates the artifact and lowers it. Throws CompiledGraphError on any
 * malformed input: a Proxy or non-object artifact, content that cannot be
 * canonicalized (getters, accessors, functions, non-plain prototypes,
 * sparse arrays, cycles, ...), wrong shapes, unknown edge endpoints,
 * invalid or duplicate slots, an output-field selection the producer does
 * not declare, a contentHash that is not a `sha256:` hex digest or does not
 * match the canonical content it claims to hash, malformed limits, order
 * indexes, input ports, output declarations or bounded-loop metadata,
 * actual node/edge counts or fan-in/fan-out over the declared limits, more
 * static inputs than input slots, or a non-empty boundedLoops list.
 */
export function compiledGraphToRuntimeGraph(compiled: CompiledGraph): CompiledRuntimeGraph {
  // Proxy first: a brand check fires no traps, while any other access on a
  // Proxy would. Everything after this line operates on our own snapshot.
  if (types.isProxy(compiled)) fail("compiled artifact must not be a Proxy");
  if (compiled === null || typeof compiled !== "object") {
    fail("compiled artifact must be a plain object");
  }
  // Descriptor-safe bounded preflight: count rejection and structural bounds
  // before any copy. No hook can execute here either.
  preflightBoundedArtifact(compiled as object);
  // Descriptor-safe validation and snapshot: the artifact is fully validated
  // and copied before any ordinary property access. The copy is a
  // null-prototype structure with exactly the own data properties validation
  // accepted, so no getter, trap, toJSON hook or inherited behavior can run
  // at any later point. allowFrozen: the compiler deep-freezes its output.
  let snapshot: unknown;
  try {
    snapshot = canonicalSnapshot(compiled, { allowFrozen: true });
  } catch (err) {
    if (err instanceof CanonicalJsonError) {
      fail(`compiled artifact content could not be canonicalized: ${err.message}`);
    }
    throw err;
  }
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    fail("compiled artifact must be a plain object");
  }
  const artifact = snapshot as CompiledGraph;

  if (!Array.isArray(artifact.nodes)) fail("compiled artifact nodes must be an array");
  if (!Array.isArray(artifact.edges)) fail("compiled artifact edges must be an array");
  if (typeof artifact.contentHash !== "string" || !HASH_RE.test(artifact.contentHash)) {
    fail("compiled artifact contentHash must be a sha256 hex digest string");
  }

  // Limits first: their shape, their global bounds and — before anything
  // else traverses the content — the ACTUAL counts against them, so an
  // oversized artifact is refused before it is walked.
  const limits = artifact.limits;
  if (limits === null || typeof limits !== "object" || Array.isArray(limits)) {
    fail("compiled artifact limits must be an object");
  }
  const l = limits as unknown as Record<string, unknown>;
  for (const key of Object.keys(l)) {
    if (!["maxNodes", "maxEdges", "maxFanIn", "maxFanOut", "maxLoopIterations"].includes(key)) {
      fail(`compiled artifact limits has unexpected key '${key}'`);
    }
  }
  for (const key of ["maxNodes", "maxEdges", "maxFanIn", "maxFanOut", "maxLoopIterations"]) {
    if (!isCount(l[key]))
      fail(`compiled artifact limits.${key} must be a finite non-negative safe integer`);
  }
  if ((l["maxLoopIterations"] as number) < 1) {
    fail("compiled artifact limits.maxLoopIterations must be >= 1");
  }
  // Documented global bounds (src/domain/limits.ts) hold at execution time
  // too, mirroring the compiler: a tampered artifact cannot raise a limit
  // above the deployment-wide maximum by editing the stamped artifact.
  if ((l["maxNodes"] as number) > GLOBAL_LIMIT_BOUNDS.maxUnits) {
    fail(
      `compiled artifact limits.maxNodes ${l["maxNodes"]} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxUnits}`,
    );
  }
  if ((l["maxEdges"] as number) > GLOBAL_LIMIT_BOUNDS.maxEdges) {
    fail(
      `compiled artifact limits.maxEdges ${l["maxEdges"]} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxEdges}`,
    );
  }
  if ((l["maxLoopIterations"] as number) > GLOBAL_LIMIT_BOUNDS.maxLoopIterations) {
    fail(
      `compiled artifact limits.maxLoopIterations ${l["maxLoopIterations"]} exceeds the global bound ${GLOBAL_LIMIT_BOUNDS.maxLoopIterations}`,
    );
  }
  if (artifact.nodes.length > (l["maxNodes"] as number)) {
    fail(
      `compiled artifact has ${artifact.nodes.length} nodes; limits.maxNodes is ` +
        `${String(l["maxNodes"])}`,
    );
  }
  if (artifact.edges.length > (l["maxEdges"] as number)) {
    fail(
      `compiled artifact has ${artifact.edges.length} edges; limits.maxEdges is ` +
        `${String(l["maxEdges"])}`,
    );
  }

  const nodeById = new Map<string, CompiledNode>();
  for (const n of artifact.nodes) {
    if (!isPlainObject(n)) fail("every compiled node must be a plain object");
    const node = n as unknown as CompiledNode;
    if (typeof node.id !== "string" || node.id.length === 0) {
      fail("every compiled node must have a non-empty string id");
    }
    if (nodeById.has(node.id)) fail(`duplicate compiled node id '${node.id}'`);
    if (typeof node.op !== "string" || node.op.length === 0) {
      fail(`compiled node '${node.id}' must have a non-empty op`);
    }
    if (!Array.isArray(node.inputTypes) || node.inputTypes.some((t) => typeof t !== "string")) {
      fail(`compiled node '${node.id}' inputTypes must be an array of strings`);
    }
    if (
      !Array.isArray(node.requiredCapabilities) ||
      node.requiredCapabilities.some((c) => typeof c !== "string" || c.length === 0)
    ) {
      fail(`compiled node '${node.id}' requiredCapabilities must be an array of non-empty strings`);
    }
    if (!isCount(node.order)) {
      fail(`compiled node '${node.id}' order must be a finite non-negative safe integer`);
    }
    if (node.inputPorts !== undefined && !Array.isArray(node.inputPorts)) {
      fail(`compiled node '${node.id}' inputPorts must be an array when present`);
    }
    if (
      Array.isArray(node.inputPorts) &&
      node.inputPorts.length > 0 &&
      (node.inputPorts.length !== node.inputTypes.length ||
        node.inputPorts.some((p) => typeof p !== "string" || p.length === 0) ||
        new Set(node.inputPorts).size !== node.inputPorts.length)
    ) {
      fail(
        `compiled node '${node.id}' inputPorts must be exactly ${node.inputTypes.length} ` +
          "unique non-empty strings (one per input slot)",
      );
    }
    if (node.outputs !== undefined) {
      if (
        !Array.isArray(node.outputs) ||
        (node.outputs.length > 0 &&
          (node.outputs.some((o) => typeof o !== "string" || o.length === 0) ||
            new Set(node.outputs).size !== node.outputs.length))
      ) {
        fail(
          `compiled node '${node.id}' outputs must be a non-empty array of unique ` +
            "non-empty strings when present",
        );
      }
    }
    if (!Array.isArray(node.staticInputs)) {
      fail(`compiled node '${node.id}' staticInputs must be an array`);
    }
    if (node.staticInputs.length > node.inputTypes.length) {
      fail(
        `compiled node '${node.id}' has ${node.staticInputs.length} static inputs but only ` +
          `${node.inputTypes.length} input slots`,
      );
    }
    nodeById.set(node.id, node);
  }
  // Execution order is a permutation of 0..n-1 recorded on the nodes; a
  // repeated or out-of-range index would make the recorded plan ambiguous.
  const orders = new Set(artifact.nodes.map((n) => (n as CompiledNode).order));
  for (const n of artifact.nodes) {
    if ((n as CompiledNode).order >= artifact.nodes.length) {
      fail(
        `compiled node '${(n as CompiledNode).id}' order is outside 0..${artifact.nodes.length - 1}`,
      );
    }
  }
  if (orders.size !== artifact.nodes.length) {
    fail("compiled node order indexes must be unique");
  }

  // Bounded-loop metadata: shape-checked even though loop execution is
  // refused, so a malformed loop record can never pass silently.
  if (artifact.boundedLoops !== undefined && !Array.isArray(artifact.boundedLoops)) {
    fail("compiled artifact boundedLoops must be an array when present");
  }
  for (const loop of artifact.boundedLoops ?? []) {
    if (loop === null || typeof loop !== "object" || Array.isArray(loop)) {
      fail("every compiled bounded loop must be an object");
    }
    const bl = loop as unknown as Record<string, unknown>;
    const body = bl["bodyNodeIds"];
    if (
      !Array.isArray(body) ||
      body.length === 0 ||
      body.some((id) => typeof id !== "string" || id.length === 0) ||
      new Set(body).size !== body.length
    ) {
      fail("every compiled bounded loop must have a non-empty bodyNodeIds array of unique strings");
    }
    if (
      typeof bl["conditionNodeId"] !== "string" ||
      (bl["conditionNodeId"] as string).length === 0 ||
      !body.includes(bl["conditionNodeId"] as string)
    ) {
      fail("every compiled bounded loop must have a conditionNodeId that is one of its body nodes");
    }
    if (!isCount(bl["maxIterations"]) || (bl["maxIterations"] as number) < 1) {
      fail("every compiled bounded loop must have a maxIterations safe integer >= 1");
    }
    for (const id of body as string[]) {
      if (!nodeById.has(id)) {
        fail(`compiled bounded loop references unknown body node '${id}'`);
      }
    }
  }
  if (Array.isArray(artifact.boundedLoops) && artifact.boundedLoops.length > 0) {
    fail("bounded loops cannot be executed: loop runtime is not implemented");
  }

  const slotEdges = new Map<string, CompiledSlotEdge[]>();
  const dependsOn = new Map<string, Set<string>>();
  for (const n of artifact.nodes) dependsOn.set((n as CompiledNode).id, new Set());
  const slotSeen = new Set<string>();
  // Fan-in/fan-out are counted as edges are validated, and the first edge
  // that pushes a node over its declared bound stops the lowering before
  // the remaining edges are processed.
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  const bump = (m: Map<string, number>, id: string, limit: number, label: string): void => {
    const next = (m.get(id) ?? 0) + 1;
    m.set(id, next);
    if (next > limit) fail(`compiled node '${id}' has ${label} ${next}; limit is ${limit}`);
  };
  for (const e of artifact.edges) {
    if (!isPlainObject(e)) fail("every compiled edge must be a plain object");
    const edge = e as unknown as GraphEdgeDef;
    if (typeof edge.from !== "string" || !nodeById.has(edge.from)) {
      fail(`compiled edge references unknown producer '${String(edge.from)}'`);
    }
    if (typeof edge.to !== "string" || !nodeById.has(edge.to)) {
      fail(`compiled edge references unknown consumer '${String(edge.to)}'`);
    }
    bump(fanIn, edge.to, l["maxFanIn"] as number, "fan-in");
    bump(fanOut, edge.from, l["maxFanOut"] as number, "fan-out");
    dependsOn.get(edge.to)!.add(edge.from);
    if (edge.inputIndex === undefined) {
      if (edge.fromOutput !== undefined) {
        fail(`compiled edge ${edge.from}->${edge.to} is dependency-only and cannot name an output`);
      }
      continue; // dependency-only: ordering, no slot
    }
    const to = nodeById.get(edge.to)!;
    if (!Number.isSafeInteger(edge.inputIndex) || edge.inputIndex < 0) {
      fail(`compiled edge ${edge.from}->${edge.to} has a non-integer or negative inputIndex`);
    }
    if (edge.inputIndex >= to.inputTypes.length) {
      fail(
        `compiled edge ${edge.from}->${edge.to} targets slot ${edge.inputIndex}, node accepts ` +
          `${to.inputTypes.length}`,
      );
    }
    const slotKey = `${edge.to}\u0000${edge.inputIndex}`;
    if (slotSeen.has(slotKey)) {
      fail(
        `compiled edge ${edge.from}->${edge.to} targets slot ${edge.inputIndex}, already fed by ` +
          "another producer",
      );
    }
    slotSeen.add(slotKey);
    // Deterministic output selection, mirroring the compiler's rules: an
    // explicit fromOutput must be declared by the producer; a missing one is
    // filled from a single-declared output; a multi-output producer without
    // a named field is ambiguous and refused. A producer with no declared
    // outputs passes its whole envelope (fromOutput stays undefined).
    let fromOutput: string | undefined = edge.fromOutput;
    const producer = nodeById.get(edge.from)!;
    const declared = producer.outputs ?? [];
    if (fromOutput !== undefined) {
      if (typeof fromOutput !== "string" || fromOutput.length === 0) {
        fail(`compiled edge ${edge.from}->${edge.to} fromOutput must be a non-empty string`);
      }
      if (!declared.includes(fromOutput)) {
        fail(
          `compiled edge ${edge.from}->${edge.to} names output '${fromOutput}' which producer ` +
            `'${edge.from}' does not declare`,
        );
      }
    } else if (declared.length === 1) {
      fromOutput = declared[0];
    } else if (declared.length > 1) {
      fail(
        `compiled edge ${edge.from}->${edge.to} targets slot ${edge.inputIndex} but producer ` +
          `'${edge.from}' declares ${declared.length} outputs and the edge names none`,
      );
    }
    const list = slotEdges.get(edge.to) ?? [];
    list.push({
      producer: edge.from,
      slot: edge.inputIndex,
      ...(fromOutput !== undefined ? { fromOutput } : {}),
    });
    slotEdges.set(edge.to, list);
  }

  // The artifact's contentHash must be the hash of its own canonical
  // content (everything but the contentHash field itself), recomputed with
  // the same canonical-hash convention the compiler and the persisted
  // artifacts use. Verified on the validated snapshot, BEFORE the lowered
  // runtime graph is built: a hash that does not verify means the plan was
  // tampered with or stamped by a foreign convention; it is refused, not
  // executed.
  const verification = verifyArtifactContentHashAllowFrozen(artifact);
  if (!verification.ok) {
    fail(
      `compiled artifact contentHash does not match its content (expected ` +
        `${verification.expected}, found ${verification.actual})`,
    );
  }

  // The artifact's own permission grants: fail-closed validation against
  // the closed vocabulary. An absent field (legacy artifact) grants
  // nothing; a present field must be an array of unique known permission
  // names — anything else is refused, not ignored.
  const rawPermissions = (artifact as Partial<CompiledGraph>).permissions;
  let permissions: readonly string[] = [];
  if (rawPermissions !== undefined) {
    if (!Array.isArray(rawPermissions)) {
      fail("compiled artifact permissions must be an array when present");
    }
    const seen = new Set<string>();
    for (const p of rawPermissions) {
      if (typeof p !== "string" || !GRAPH_PERMISSIONS.includes(p as PersistedPermission)) {
        fail(
          `compiled artifact permissions contains a name outside the closed ` +
            `permission vocabulary: '${String(p)}'`,
        );
      }
      if (seen.has(p)) {
        fail(`compiled artifact permissions contains duplicate permission '${p}'`);
      }
      seen.add(p);
    }
    permissions = rawPermissions;
  }

  const nodes: RuntimeNode[] = artifact.nodes.map((n) => {
    const c = n as CompiledNode;
    return {
      id: c.id,
      op: c.op,
      // The artifact's per-node explicit grants, validated above as an
      // array of non-empty strings. The compiled path authorizes unmapped
      // ops strictly through this list, so it is lowered verbatim.
      requiredCapabilities: [...c.requiredCapabilities],
      dependsOn: [...(dependsOn.get(c.id) ?? [])].sort(),
    };
  });

  return {
    graph: { id: `compiled-${artifact.contentHash}`, nodes },
    slotEdges,
    nodeById,
    permissions,
  };
}
