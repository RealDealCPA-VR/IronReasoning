/**
 * Capabilities: deterministic, locally-registered operations that units may
 * call. The set of allowed capability names is closed; anything outside it
 * fails authorization.
 */

import type { Money } from "./money.js";

export type CapabilityName =
  | "money.add"
  | "money.subtract"
  | "money.invariant"
  | "lexical.search"
  | "ledger.append"
  | "registry.read";

export const CAPABILITY_NAMES: readonly CapabilityName[] = [
  "money.add",
  "money.subtract",
  "money.invariant",
  "lexical.search",
  "ledger.append",
  "registry.read",
];

export function isCapabilityName(value: string): value is CapabilityName {
  return (CAPABILITY_NAMES as readonly string[]).includes(value);
}

export interface CapabilityInput {
  readonly name: CapabilityName;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface CapabilityOutput {
  readonly ok: boolean;
  /** Deterministic result payload; shapes vary by capability. */
  readonly result?: Readonly<Record<string, unknown>>;
  /** Money metered by this invocation, when the capability is metered. */
  readonly meteredCost?: Money;
  readonly error?: string;
}
