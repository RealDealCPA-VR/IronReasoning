/**
 * Feature flags for Iron Reasoning scaffolding.
 *
 * Rules:
 * - Defaults are safe: every flag that enables network egress, mutation of
 *   protected evaluation definitions, or non-local model routing is OFF.
 * - Flags are read once at startup; callers pass overrides explicitly.
 * - Unknown keys in overrides are rejected rather than silently accepted.
 */

import { types } from "node:util";

export type FeatureFlagName =
  | "cloudModelEgress"
  | "remoteRetrieval"
  | "optimizerAutoPromotion"
  | "distillationWriteback"
  | "checkpointPersistence"
  | "ordinaryFallback"
  | "localModelExecution";

export interface FeatureFlags {
  /** Allow routing model calls to cloud providers. Default: false (local-only). */
  cloudModelEgress: boolean;
  /** Allow retrieval from remote indexes. Default: false. */
  remoteRetrieval: boolean;
  /** Allow the optimizer to promote experiments without explicit approval. Default: false. */
  optimizerAutoPromotion: boolean;
  /** Allow distillation to write back into the registry. Default: false. */
  distillationWriteback: boolean;
  /** Allow persisting checkpoints outside memory. Default: false. */
  checkpointPersistence: boolean;
  /** Allow falling back to ordinary (non-IJ) reasoning when IJ is unavailable. Default: false. */
  ordinaryFallback: boolean;
  /** Allow real model execution against a network-local endpoint. Default: false. */
  localModelExecution: boolean;
}

export const DEFAULT_FEATURE_FLAGS: Readonly<FeatureFlags> = Object.freeze({
  cloudModelEgress: false,
  remoteRetrieval: false,
  optimizerAutoPromotion: false,
  distillationWriteback: false,
  checkpointPersistence: false,
  ordinaryFallback: false,
  localModelExecution: false,
});

const FLAG_NAMES: readonly FeatureFlagName[] = [
  "cloudModelEgress",
  "remoteRetrieval",
  "optimizerAutoPromotion",
  "distillationWriteback",
  "checkpointPersistence",
  "ordinaryFallback",
  "localModelExecution",
];

export function isFeatureFlagName(value: string): value is FeatureFlagName {
  return (FLAG_NAMES as readonly string[]).includes(value);
}

export interface FlagOverride {
  [name: string]: boolean;
}

/**
 * Resolve the effective flag set. Safe defaults are the base; explicit
 * overrides are applied only for known flag names and only when boolean.
 * Throws on unknown names or non-boolean values so misconfiguration fails
 * closed instead of silently defaulting.
 *
 * Overrides are descriptor-validated before any value is read: proxies are
 * rejected before their ownKeys/getOwnPropertyDescriptor traps can run, and
 * accessor, hidden, symbol-keyed or unknown fields are rejected. Values are
 * only ever read off own enumerable data descriptors, so flags can never be
 * enabled by inherited or getter-driven state.
 */
export function resolveFeatureFlags(overrides?: FlagOverride): Readonly<FeatureFlags> {
  const resolved: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };
  if (overrides === undefined) {
    return Object.freeze(resolved);
  }
  if (types.isProxy(overrides)) {
    throw new Error("feature flag overrides proxy is not accepted");
  }
  if (Object.getOwnPropertySymbols(overrides).length > 0) {
    throw new Error("feature flag overrides must not carry symbol-keyed fields");
  }
  for (const name of Object.getOwnPropertyNames(overrides)) {
    if (!isFeatureFlagName(name)) {
      throw new Error(`Unknown feature flag: ${name}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(overrides, name)!;
    if (!("value" in descriptor)) {
      throw new TypeError(`Feature flag ${name} must be a boolean, not an accessor`);
    }
    if (!descriptor.enumerable) {
      throw new TypeError(`Feature flag ${name} must not be hidden`);
    }
    if (typeof descriptor.value !== "boolean") {
      throw new TypeError(`Feature flag ${name} must be a boolean`);
    }
    resolved[name] = descriptor.value;
  }
  return Object.freeze(resolved);
}

/**
 * Guard used by egress-enforcing call sites. Throws unless the flag is
 * explicitly enabled; the default configuration always refuses.
 */
export function requireFlag(flags: FeatureFlags, name: FeatureFlagName, action: string): void {
  // Own data descriptor only: an accessor or an inherited flag is not an
  // enablement. Anything that is not own-data-true fails closed.
  const descriptor = Object.getOwnPropertyDescriptor(flags, name);
  const value = descriptor !== undefined && "value" in descriptor ? descriptor.value : false;
  if (value !== true) {
    throw new Error(
      `Feature flag ${name} is disabled (fail-closed); refusing to ${action}. ` +
        `Local-only operation is the default.`,
    );
  }
}
