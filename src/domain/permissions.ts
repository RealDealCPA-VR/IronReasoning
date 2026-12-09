/**
 * Closed permission vocabulary for graphs and units.
 *
 * The graph schema (schemas/graph.schema.json) defines the closed set of
 * graph-level permissions; units declare the tools they invoke in
 * `allowedTools`. This module is the single mapping between the two: every
 * tool name a unit may declare maps to the graph permission it requires.
 * The vocabulary is closed — a tool name outside the map is unsupported and
 * fails closed — so no permission is ever invented for an undeclared tool.
 * In particular, there is no permission in the closed set corresponding to
 * a remote/cloud model declaration, so such a declaration is rejected
 * rather than silently authorized.
 */

import type { PersistedPermission } from "./persisted.js";

/**
 * The closed graph permission set, mirroring the schema enum. Kept here so
 * runtime code can consult the vocabulary without re-deriving it.
 */
export const GRAPH_PERMISSIONS: readonly PersistedPermission[] = [
  "local-read",
  "local-write",
  "network-local-model",
  "capability:money",
  "capability:ledger",
  "capability:retrieval",
];

/**
 * Closed map from declared unit tool names to the graph permission each
 * requires. `local-model:inference` executes a model on the network-local
 * scope, so it requires the graph to declare `network-local-model` (which
 * is compatible with the graph's `local-only` network boundary: local model
 * egress is local egress). Every permission-gated built-in capability is
 * mapped to the graph permission that authorizes it: the money operations
 * to `capability:money`, `ledger.append` to `capability:ledger`,
 * `lexical.search` to `capability:retrieval` and `registry.read` to
 * `local-read`. Any tool name not in this map is unsupported and must fail
 * closed; the set contains no remote-model entry (and no entry for any
 * other model-execution name, however spelled) because the closed
 * permission vocabulary has no corresponding explicit permission. A model
 * executed under a name outside this map is therefore never implicitly
 * authorized: on the compiled runtime path an operation that is neither
 * mapped here nor explicitly granted by the artifact's own per-node
 * requiredCapabilities cannot execute at all.
 */
/**
 * Null-prototype and frozen: no inherited or prototype-polluted key can
 * ever authorize a tool, and the table cannot be mutated after load.
 * Lookups below check own keys only, so even a name like "constructor" or
 * "__proto__" is treated strictly as data.
 */
export const TOOL_PERMISSIONS: Readonly<Record<string, PersistedPermission>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, PersistedPermission>, {
    "local-model:inference": "network-local-model",
    "money.add": "capability:money",
    "money.subtract": "capability:money",
    "money.invariant": "capability:money",
    "ledger.append": "capability:ledger",
    "lexical.search": "capability:retrieval",
    "registry.read": "local-read",
  }),
);

/** The graph permission a declared tool requires, or undefined when the
 * tool name is outside the closed vocabulary (unsupported: fail closed). */
export function requiredPermissionForTool(tool: string): PersistedPermission | undefined {
  // Own-key-only read: on a null-prototype frozen table this is also
  // prototype-safe, but the explicit hasOwn keeps the contract explicit.
  return Object.hasOwn(TOOL_PERMISSIONS, tool) ? TOOL_PERMISSIONS[tool] : undefined;
}

/** Whether a declared tool name is a model-execution tool (maps to a
 * model-scoped permission, `network-local-model`). */
export function isModelTool(tool: string): boolean {
  return requiredPermissionForTool(tool) === "network-local-model";
}

/**
 * Whether a declared tool name LOOKS like a model-execution tool. Any name
 * matching this heuristic must map to an entry in the closed vocabulary
 * (TOOL_PERMISSIONS); an unmapped model-like name is unsupported and fails
 * closed.
 */
export function isModelLikeTool(tool: string): boolean {
  return /(?:^|[.:_-])(model|llm|inference|chat)(?:$|[.:_-])/i.test(tool) || /model/i.test(tool);
}
