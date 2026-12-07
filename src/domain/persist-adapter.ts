/**
 * Adapters between persisted artifact shapes (schemas/, authoritative) and
 * runtime shapes (src/domain, src/ledger, src/compiler).
 *
 * Conversions here are total and honest: where a persisted value has no
 * runtime equivalent the adapter throws PersistedShapeError instead of
 * inventing data. Where the conversion loses information the loss is noted
 * on the function.
 */

import type { EvidenceReference } from "./evidence.js";
import type {
  PersistedEvidenceReference,
  PersistedEvalCheck,
  PersistedEvalCase,
  PersistedGraph,
  PersistedGraphNode,
  PersistedLedgerRecord,
  PersistedReasoningUnit,
} from "./persisted.js";
import { GLOBAL_LIMIT_BOUNDS } from "./limits.js";
import type {
  BoundedLoop,
  CompileInput,
  GraphEdgeDef,
  GraphNodeDef,
  GraphLimits,
} from "../compiler/compile.js";
import type { LedgerRecord } from "../ledger/ledger.js";
import type { Metric, MetricKind } from "../eval/index.js";

/** Raised when a persisted shape has no honest runtime equivalent. */
export class PersistedShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersistedShapeError";
  }
}

// ------------------------------------------------------------------ evidence

const EVIDENCE_KIND_TO_RUNTIME: Partial<
  Record<PersistedEvidenceReference["kind"], EvidenceReference["kind"]>
> = {
  document: "document",
  file: "document",
  transcript: "transcript",
  "tool-output": "tool-output",
  "database-row": "ledger-entry",
};

const EVIDENCE_TRUST_TO_RUNTIME: Record<
  NonNullable<PersistedEvidenceReference["trust"]>,
  EvidenceReference["trust"]
> = {
  verified: "trusted",
  unverified: "untrusted",
  derived: "untrusted",
};

/**
 * Maps a persisted evidence reference onto the runtime EvidenceReference.
 * `user-input` and `manual-note` have no runtime evidence kind and are
 * refused rather than silently reclassified. `source` becomes the locator;
 * a `uri`, when present, is preserved verbatim in the description-free
 * locator only if there is no source. Trust "derived" and "unverified" both
 * map to "untrusted": derived content is not verified content.
 */
export function persistedEvidenceToRuntime(p: PersistedEvidenceReference): EvidenceReference {
  const kind = EVIDENCE_KIND_TO_RUNTIME[p.kind];
  if (!kind) {
    throw new PersistedShapeError(
      `persisted evidence kind "${p.kind}" has no runtime equivalent (evidence ${p.evidenceId})`,
    );
  }
  const base: EvidenceReference = {
    id: p.evidenceId,
    kind,
    locator: p.source,
    trust: EVIDENCE_TRUST_TO_RUNTIME[p.trust ?? "unverified"],
  };
  return {
    ...base,
    ...(p.contentHash ? { contentHash: p.contentHash } : {}),
    ...(p.retrievedAt ? { capturedAt: p.retrievedAt } : {}),
  };
}

// ------------------------------------------------------------------ ledger

/**
 * Maps a persisted ledger record onto the runtime LedgerRecord. The runtime
 * record carries an untyped `payload`, so the persisted fields beyond
 * seq/runId/type/recordedAt ride inside it verbatim. The runtime chain hash
 * is recomputed by the Ledger on append; a persisted `contentHash` is not
 * carried over because it hashes a different serialization.
 */
export function persistedLedgerRecordToRuntime(p: PersistedLedgerRecord): LedgerRecord {
  const { seq, runId, type, recordedAt, contentHash: _ignored, ...payload } = p;
  void _ignored;
  return { seq, ts: recordedAt, runId, type, payload };
}

// ------------------------------------------------------------------ eval

const EVAL_OP_TO_METRIC: Partial<Record<PersistedEvalCheck["op"], MetricKind>> = {
  equals: "exact-match",
  "money-equals": "decimal-invariant",
};

/**
 * Maps the subset of persisted eval checks that the runtime metric kinds can
 * express exactly. `not-equals`, `in-range`, `is-nonempty` and `is-empty`
 * have no runtime metric kind and are refused.
 */
export function persistedEvalCheckToMetric(check: PersistedEvalCheck): Metric {
  const kind = EVAL_OP_TO_METRIC[check.op];
  if (!kind) {
    throw new PersistedShapeError(
      `persisted eval op "${check.op}" has no runtime metric equivalent (port ${check.port})`,
    );
  }
  const expected = check.value;
  if (typeof expected !== "string") {
    throw new PersistedShapeError(
      `persisted eval check on port ${check.port} needs a string value for op "${check.op}"`,
    );
  }
  return { kind, field: check.port, expected };
}

export function persistedEvalCaseToMetrics(c: PersistedEvalCase): Metric[] {
  return c.expected.checks.map(persistedEvalCheckToMetric);
}

// ------------------------------------------------------------------ compiler

/** Compiler limits used when compiling a persisted graph. Persisted graphs
 * declare no fan bounds; 1000 is a deliberately generous ceiling so the
 * compiler's own fan check never fires before the semantic validator's. */
const COMPILE_COMPAT_LIMITS: GraphLimits = {
  maxNodes: GLOBAL_LIMIT_BOUNDS.maxUnits,
  maxEdges: GLOBAL_LIMIT_BOUNDS.maxEdges,
  maxFanIn: 1_000,
  maxFanOut: 1_000,
  maxLoopIterations: GLOBAL_LIMIT_BOUNDS.maxLoopIterations,
};

export interface PersistedGraphToCompileInputResult {
  ok: boolean;
  input?: CompileInput;
  errors?: string[];
  /** Number of edges dropped because they carry no input slot. */
  droppedEdges?: number;
}

/**
 * Lowers a persisted graph onto the current compiler's CompileInput, as far
 * as the shapes are representable. Represented: node ids, references,
 * duplicate detection, per-edge input slot resolution, bounded-loop
 * bodies/conditions/iteration caps, node and edge limits, cycle rejection.
 * Not represented (and therefore neutralized here, enforced instead by the
 * semantic validator): the compiler types each node by ONE output type and
 * input slots, while persisted units have named multi-port inputs and
 * outputs, so every compiled type is passed as "any"; the compiler's `op` is
 * a capability name while persisted nodes reference units, so each unit id
 * is granted as its own op and per-node capability checks are left to the
 * semantic validator.
 *
 * Edges without a `toPort` (control edges and loop element feeds) carry no
 * input slot and are dropped; `droppedEdges` reports how many.
 */
export function persistedGraphToCompileInput(
  graph: PersistedGraph,
  units: readonly PersistedReasoningUnit[],
): PersistedGraphToCompileInputResult {
  const errors: string[] = [];
  const unitById = new Map<string, PersistedReasoningUnit>();
  for (const u of units) unitById.set(u.id, u);

  const nodes: GraphNodeDef[] = [];
  for (const node of graph.units) {
    const unit = unitById.get(node.unitId);
    if (!unit) {
      errors.push(`node "${node.nodeId}" references unknown unit "${node.unitId}"`);
      continue;
    }
    nodes.push({
      id: node.nodeId,
      op: node.unitId,
      outputType: "any",
      inputTypes: unit.inputs.map(() => "any"),
      staticInputs: [],
      requiredCapabilities: [],
    });
  }
  if (errors.length > 0) return { ok: false, errors };

  const edges: GraphEdgeDef[] = [];
  let dropped = 0;
  for (const e of graph.edges) {
    const target = graph.units.find((n) => n.nodeId === e.to);
    if (!target) {
      errors.push(`edge ${e.from}->${e.to} references unknown node "${e.to}"`);
      continue;
    }
    if (e.toPort === undefined) {
      // Control edges and loop element feeds: no input slot to reserve.
      dropped += 1;
      continue;
    }
    const unit = unitById.get(target.unitId);
    if (!unit) {
      errors.push(`edge ${e.from}->${e.to} targets node with unknown unit "${target.unitId}"`);
      continue;
    }
    const inputIndex = unit.inputs.findIndex((p) => p.name === e.toPort);
    if (inputIndex < 0) {
      errors.push(`edge ${e.from}->${e.to} names unknown input port "${e.toPort}"`);
      continue;
    }
    edges.push({ from: e.from, to: e.to, inputIndex });
  }
  if (errors.length > 0) return { ok: false, errors, droppedEdges: dropped };

  const boundedLoops: BoundedLoop[] = [];
  for (const node of graph.units) {
    if (!node.isBoundedLoop) continue;
    const loopNodes = loopParticipants(graph, node, units);
    const exit = loopExitNode(graph, node, units);
    if (!exit) {
      errors.push(`loop "${node.nodeId}" has no identifiable exit-condition node`);
      continue;
    }
    boundedLoops.push({
      bodyNodeIds: [...loopNodes, exit.nodeId],
      maxIterations: node.maxIterations ?? GLOBAL_LIMIT_BOUNDS.maxLoopIterations,
      conditionNodeId: exit.nodeId,
    });
  }
  if (errors.length > 0) return { ok: false, errors, droppedEdges: dropped };

  const grants = new Set<string>([...new Set(nodes.map((n) => n.op))]);
  return {
    ok: true,
    droppedEdges: dropped,
    input: {
      nodes,
      edges,
      boundedLoops,
      limits: COMPILE_COMPAT_LIMITS,
      grantedCapabilities: [...grants],
    },
  };
}

/** Nodes inside one loop body: the loop node plus its body-feed targets,
 * derived with the SAME rule the semantic validator uses (persisted units
 * have no explicit body declaration, so the body is the set of nodes fed
 * by data edges out of the loop node): an unnamed data feed targets the
 * body, and an array->object feed from the loop's output to a named input
 * port is an element feed into the body. Targets are deduplicated, and the
 * loop node itself is always included. The exit-condition node is added
 * separately by the caller. */
function loopParticipants(
  graph: PersistedGraph,
  loop: PersistedGraphNode,
  units: readonly PersistedReasoningUnit[],
): string[] {
  const participants = new Set<string>([loop.nodeId]);
  const unitById = new Map(units.map((u) => [u.id, u] as const));
  const loopUnit = unitById.get(loop.unitId);
  for (const e of graph.edges) {
    if (e.from !== loop.nodeId || e.kind !== "data") continue;
    const target = graph.units.find((n) => n.nodeId === e.to);
    if (!target) continue;
    const targetUnit = unitById.get(target.unitId);
    if (!targetUnit) continue;
    if (e.toPort === undefined) {
      // Unnamed feed out of the loop: the loop's array output is the body
      // input; the semantic validator treats this identically.
      participants.add(e.to);
      continue;
    }
    const from = loopUnit?.outputs?.find((p) => p.name === e.fromPort);
    const to = targetUnit.inputs?.find((p) => p.name === e.toPort);
    if (from && to && from.type === "array" && to.type === "object") {
      participants.add(e.to);
    }
  }
  return [...participants];
}

/** The exit-condition node: the control-edge target whose unit outputs a
 * boolean "continue" port. Mirrors the semantic validator's rule. */
function loopExitNode(
  graph: PersistedGraph,
  loop: PersistedGraphNode,
  units: readonly PersistedReasoningUnit[],
): PersistedGraphNode | undefined {
  const unitById = new Map(units.map((u) => [u.id, u] as const));
  for (const e of graph.edges) {
    if (e.from !== loop.nodeId || e.kind !== "control") continue;
    const target = graph.units.find((n) => n.nodeId === e.to);
    if (!target) continue;
    const unit = unitById.get(target.unitId);
    if (!unit) continue;
    const hasContinue = unit.outputs.some((p) => p.name === "continue" && p.type === "boolean");
    if (hasContinue) return target;
  }
  return undefined;
}
