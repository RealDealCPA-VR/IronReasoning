/**
 * Model routing: profiles select a model for a task; egress policy
 * constrains where requests may go. Local-only egress is enforced hard:
 * a route that targets a remote endpoint while the profile is local-only
 * is rejected before any request is constructed.
 *
 * Profiles are registered by ID and stored deep-frozen; cloud routing
 * additionally requires the cloudModelEgress feature flag (fail-closed:
 * the default flag set refuses remote routes).
 */

import { DEFAULT_FEATURE_FLAGS, type FeatureFlags } from "../config/feature-flags.js";
import { canonicalSnapshot } from "../shared/canonical-json.js";
import { types } from "node:util";

type FeatureFlagName = keyof FeatureFlags;

const FLAG_FLAG_NAMES = [
  "cloudModelEgress",
  "remoteRetrieval",
  "optimizerAutoPromotion",
  "distillationWriteback",
  "checkpointPersistence",
  "ordinaryFallback",
  "localModelExecution",
] as const;

export type EgressPolicy = "local-only" | "allow-remote";

export interface ModelProfile {
  readonly id?: string;
  readonly name: string;
  readonly egress: EgressPolicy;
  /** Hard local-only override: no remote route even if the flag allows it. */
  readonly localOnly?: boolean;
  /** Remote endpoints, permitted only when egress is allow-remote. */
  readonly remoteEndpoints?: readonly string[];
  /** Local endpoints that are always permitted when reachable. */
  readonly localEndpoints: readonly string[];
  /** Routing hints, e.g. "long-context" or "fast". Advisory only. */
  readonly hints?: readonly string[];
}

export type RouteTarget =
  | { readonly kind: "local"; readonly endpoint: string }
  | { readonly kind: "remote"; readonly endpoint: string };

export interface RouteRequest {
  readonly profile: Readonly<ModelProfile>;
  /** Optional preferred endpoint; must still satisfy the egress policy. */
  readonly preferred?: string;
}

export class EgressViolationError extends Error {
  constructor(profileName: string, endpoint: string) {
    super(
      `Egress policy violation: profile '${profileName}' is local-only but route targets '${endpoint}'.`,
    );
    this.name = "EgressViolationError";
  }
}

export class CloudEgressDisabledError extends Error {
  constructor(profileName: string, endpoint: string) {
    super(
      `Cloud egress is disabled: profile '${profileName}' cannot route to '${endpoint}' ` +
        `without the cloudModelEgress flag.`,
    );
    this.name = "CloudEgressDisabledError";
  }
}

export class NoAvailableRouteError extends Error {
  constructor(profileName: string) {
    super(`No available route satisfies profile '${profileName}'.`);
    this.name = "NoAvailableRouteError";
  }
}

/**
 * Exact loopback check using WHATWG URL parsing. A hostname is loopback only
 * when it parses as http/https and its parsed hostname is "localhost",
 * "[::1]", or an address in 127.0.0.0/8. Prefix sniffing ("starts with
 * http://127.0.0.1") is deliberately not used: it matches attacker hosts
 * like http://127.0.0.1.evil.example/. unix:// sockets are local by
 * definition and are not WHATWG-parseable.
 */
export function isLocalEndpoint(endpoint: string): boolean {
  if (endpoint.startsWith("unix://")) return true;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function isRemoteEndpoint(endpoint: string): boolean {
  return !isLocalEndpoint(endpoint);
}

/** Pure egress check; the router and tests use it directly. */
export function checkEgress(
  profile: Readonly<ModelProfile>,
  target: RouteTarget,
): { ok: true } | { ok: false; reason: string } {
  const localOnly = profile.egress === "local-only" || profile.localOnly === true;
  if (localOnly && (target.kind === "remote" || isRemoteEndpoint(target.endpoint))) {
    return {
      ok: false,
      reason: `local-only profile cannot route to '${target.endpoint}'`,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Registered, immutable profiles by ID.

const PROFILE_ID_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(`invalid model profile: ${message}`);
    this.name = "ProfileValidationError";
  }
}

function validateProfile(profile: Readonly<ModelProfile>): void {
  if (!profile.name || typeof profile.name !== "string") {
    throw new ProfileValidationError("name must be a non-empty string");
  }
  if (profile.id !== undefined && !PROFILE_ID_RE.test(profile.id)) {
    throw new ProfileValidationError(`id "${String(profile.id)}" is not a valid profile id`);
  }
  if (profile.egress !== "local-only" && profile.egress !== "allow-remote") {
    throw new ProfileValidationError(`profile "${profile.name}" has unknown egress policy`);
  }
  if (profile.localOnly !== undefined && typeof profile.localOnly !== "boolean") {
    throw new ProfileValidationError(`profile "${profile.name}" has a non-boolean localOnly flag`);
  }
  if (!Array.isArray(profile.localEndpoints)) {
    throw new ProfileValidationError(`profile "${profile.name}" is missing localEndpoints`);
  }
  for (const endpoint of profile.localEndpoints) {
    if (typeof endpoint !== "string" || endpoint.length === 0) {
      throw new ProfileValidationError(`profile "${profile.name}" has a malformed local endpoint`);
    }
  }
  if (profile.remoteEndpoints !== undefined) {
    if (!Array.isArray(profile.remoteEndpoints)) {
      throw new ProfileValidationError(
        `profile "${profile.name}" has non-array remoteEndpoints (string-as-array)`,
      );
    }
    for (const endpoint of profile.remoteEndpoints) {
      if (typeof endpoint !== "string" || endpoint.length === 0) {
        throw new ProfileValidationError(
          `profile "${profile.name}" has a malformed remote endpoint`,
        );
      }
    }
  }
  if (profile.hints !== undefined) {
    if (!Array.isArray(profile.hints)) {
      throw new ProfileValidationError(`profile "${profile.name}" has non-array hints`);
    }
    for (const hint of profile.hints) {
      if (typeof hint !== "string") {
        throw new ProfileValidationError(`profile "${profile.name}" has a non-string hint`);
      }
    }
  }
}

/**
 * Descriptor-safe normalization: the caller's profile is converted to a
 * validated plain-data snapshot (null-prototype containers, values read off
 * own data descriptors) before any field is read directly. Hostile input —
 * proxies, getters, hidden or symbol-keyed fields, sparse arrays, class
 * instances, cycles — is rejected by `canonicalSnapshot` without any
 * accessor or proxy trap ever executing. Only the safe copy is stored.
 */
function normalizeProfile(profile: Readonly<ModelProfile>): Readonly<ModelProfile> {
  if (types.isProxy(profile)) {
    throw new ProfileValidationError("proxy profiles are not accepted");
  }
  const safe = canonicalSnapshot(profile, { allowFrozen: true }) as ModelProfile;
  validateProfile(safe);
  return safe;
}

function deepFreeze<T>(value: T): T {
  const freeze = (v: unknown): void => {
    if (v && typeof v === "object" && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const key of Object.getOwnPropertyNames(v)) {
        freeze((v as Record<string, unknown>)[key]);
      }
    }
  };
  freeze(value);
  return value;
}

/** Content-addressable, frozen profile store. Profiles cannot be redefined. */
export class ModelProfileRegistry {
  private readonly profiles = new Map<string, Readonly<ModelProfile>>();

  register(profile: Readonly<ModelProfile> & { id: string }): Readonly<ModelProfile> {
    const safe = normalizeProfile(profile);
    if (!safe.id || typeof safe.id !== "string") {
      throw new ProfileValidationError("registered profiles must carry a non-empty string id");
    }
    if (this.profiles.has(safe.id)) {
      throw new ProfileValidationError(`profile id "${safe.id}" is already registered`);
    }
    const stored = deepFreeze(safe);
    this.profiles.set(safe.id, stored);
    return stored;
  }

  get(id: string): Readonly<ModelProfile> | undefined {
    return this.profiles.get(id);
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  list(): readonly Readonly<ModelProfile>[] {
    return Object.freeze([...this.profiles.values()]);
  }
}

const ARRAY_INDEX_RE = /^(0|[1-9][0-9]*)$/;

/**
 * Descriptor-validate the outer constructor profile array before any map or
 * indexed read. Proxies are rejected first so no trap can run; the internal
 * [[Prototype]] must be Array.prototype (subclasses and non-arrays are
 * rejected); every own key must be a canonical array index or "length";
 * every element in 0..length-1 must be an own enumerable data property, so
 * holes, accessors and hidden elements are rejected. Values are copied from
 * own data descriptors only: no getter or trap is ever invoked.
 */
function validateProfileArray(profiles: unknown): ModelProfile[] {
  if (typeof profiles !== "object" || profiles === null || types.isProxy(profiles)) {
    throw new ProfileValidationError("profile arrays must be plain arrays, not proxies");
  }
  if (Object.getPrototypeOf(profiles) !== Array.prototype) {
    throw new ProfileValidationError(
      "profile arrays must have Array.prototype, not a subclass or foreign prototype",
    );
  }
  const length = readOwnValue(profiles, "length");
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
    throw new ProfileValidationError("profile arrays must carry a valid numeric length");
  }
  for (const key of Reflect.ownKeys(profiles)) {
    if (typeof key === "symbol") {
      throw new ProfileValidationError("profile arrays must not carry symbol-keyed properties");
    }
    if (key === "length") continue;
    // A numeric key must be a *valid* array index (< 2**32 - 1) that also
    // falls inside 0..length-1. Index-syntax alone is not enough: the
    // 2**32 - 1 sentinel and out-of-range extras are rejected.
    if (!ARRAY_INDEX_RE.test(key) || Number(key) >= 2 ** 32 - 1 || Number(key) >= length) {
      throw new ProfileValidationError(`profile arrays must not carry extra property "${key}"`);
    }
  }
  const copy: ModelProfile[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(profiles, i);
    if (descriptor === undefined) {
      throw new ProfileValidationError(`profile arrays must not be sparse: index ${i} is a hole`);
    }
    if (!("value" in descriptor)) {
      throw new ProfileValidationError(`profile array element ${i} must be data, not an accessor`);
    }
    if (!descriptor.enumerable) {
      throw new ProfileValidationError(`profile array element ${i} must not be hidden`);
    }
    copy.push(descriptor.value as ModelProfile);
  }
  return copy;
}

// ---------------------------------------------------------------------------

export class ModelRouter {
  private readonly flags: FeatureFlags;
  private readonly profiles: readonly Readonly<ModelProfile>[];

  constructor(profiles: readonly Readonly<ModelProfile>[], flags?: FeatureFlags) {
    // Snapshot caller input: profiles are validated, cloned and deep-frozen;
    // flags are descriptor-validated and copied into a frozen object.
    // Post-construction mutation of caller-owned objects cannot change
    // routing policy or enable egress. No accessor or proxy trap is ever
    // executed on caller input.
    this.profiles = Object.freeze(
      validateProfileArray(profiles).map((profile) => deepFreeze(normalizeProfile(profile))),
    );
    this.flags = flags === undefined ? DEFAULT_FEATURE_FLAGS : validateFlagSource(flags);
  }

  /** Resolve a registered profile by ID and route it. */
  routeById(id: string, request: Omit<RouteRequest, "profile"> = {}): RouteTarget {
    // Descriptor-validate the caller's partial request before any read;
    // no spread of caller input happens anywhere in this method.
    const fields = validateRequestFields(request, ["preferred"]);
    // Stable profile ID first; the profile's declared name is a fallback.
    const profile =
      this.profiles.find((p) => p.id === id) ?? this.profiles.find((p) => p.name === id);
    if (!profile) throw new NoAvailableRouteError(id);
    return this.selectRoute(profile, fields["preferred"]);
  }

  private assertRemotePermitted(profile: Readonly<ModelProfile>, endpoint: string): void {
    const target: RouteTarget = { kind: "remote", endpoint };
    const verdict = checkEgress(profile, target);
    if (!verdict.ok) throw new EgressViolationError(profile.name, endpoint);
    if (!this.flags.cloudModelEgress) {
      throw new CloudEgressDisabledError(profile.name, endpoint);
    }
  }

  /** Deterministically select the first permitted route for the profile. */
  route(request: RouteRequest): RouteTarget {
    // Descriptor-validate the outer request before any reflective read: a
    // proxy is rejected before its ownKeys/getOwnPropertyDescriptor traps
    // can run, and accessors, hidden and symbol-keyed or extra fields are
    // rejected without being read.
    const fields = validateRequestFields(request, ["profile", "preferred"]);
    const profileRef = fields["profile"];
    if (typeof profileRef !== "object" || profileRef === null) {
      throw new ProfileValidationError("route request must carry a profile object");
    }
    // Route only against the router's own frozen snapshot: the request
    // profile is resolved by ID/name without executing any of its accessors,
    // and an unregistered profile is rejected outright. There is no
    // caller-owned fallback.
    const profile = this.resolveRegistered(profileRef);
    return this.selectRoute(profile, fields["preferred"]);
  }

  private selectRoute(profile: Readonly<ModelProfile>, preferred: unknown): RouteTarget {
    if (typeof preferred === "string" && preferred.length > 0) {
      const kind: RouteTarget["kind"] = isLocalEndpoint(preferred) ? "local" : "remote";
      const target: RouteTarget = { kind, endpoint: preferred };
      const verdict = checkEgress(profile, target);
      if (!verdict.ok) throw new EgressViolationError(profile.name, preferred);
      if (kind === "remote") {
        if (!(profile.remoteEndpoints ?? []).includes(preferred)) {
          throw new EgressViolationError(profile.name, preferred);
        }
        this.assertRemotePermitted(profile, preferred);
      }
      return target;
    }

    for (const endpoint of profile.localEndpoints) {
      if (isLocalEndpoint(endpoint)) return { kind: "local", endpoint };
    }

    if (!profile.localOnly && profile.egress === "allow-remote") {
      const first = (profile.remoteEndpoints ?? [])[0];
      if (first) {
        this.assertRemotePermitted(profile, first);
        return { kind: "remote", endpoint: first };
      }
    }

    throw new NoAvailableRouteError(profile.name);
  }

  private resolveRegistered(profileRef: unknown): Readonly<ModelProfile> {
    // Proxies are rejected before any reflective read so no trap can run.
    if (typeof profileRef !== "object" || profileRef === null || types.isProxy(profileRef)) {
      throw new ProfileValidationError("proxy route requests are not accepted");
    }
    // Own-data-descriptor reads only: a hostile accessor is never invoked.
    const id = readOwnValue(profileRef, "id");
    if (typeof id === "string") {
      const byId = this.profiles.find((p) => p.id === id);
      if (byId) return byId;
    }
    const name = readOwnValue(profileRef, "name");
    if (typeof name === "string") {
      const byName = this.profiles.find((p) => p.name === name);
      if (byName) return byName;
    }
    throw new NoAvailableRouteError(
      typeof name === "string" && name.length > 0 ? name : "unknown profile",
    );
  }
}

/**
 * Descriptor-validate a caller-supplied request envelope before any value
 * is read. Proxy requests are rejected before ownKeys or
 * getOwnPropertyDescriptor can fire; symbol-keyed, extra, hidden and
 * accessor fields are rejected. Only own enumerable data descriptors for
 * the allowed keys are read. Inherited state is invisible throughout.
 */
function validateRequestFields(
  request: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  // Deterministic shape check before any reflection: null, primitives and
  // functions are rejected outright, before isProxy or descriptor reads.
  if (typeof request !== "object" || request === null) {
    throw new ProfileValidationError("route requests must be objects");
  }
  if (types.isProxy(request)) {
    throw new ProfileValidationError("proxy route requests are not accepted");
  }
  if (Object.getOwnPropertySymbols(request).length > 0) {
    throw new ProfileValidationError("route requests must not carry symbol-keyed fields");
  }
  for (const name of Object.getOwnPropertyNames(request)) {
    if (!allowed.includes(name)) {
      throw new ProfileValidationError(`route request field "${name}" is not accepted`);
    }
  }
  const fields: Record<string, unknown> = {};
  for (const name of allowed) {
    const descriptor = Object.getOwnPropertyDescriptor(request, name);
    if (descriptor === undefined) continue;
    if (!("value" in descriptor)) {
      throw new ProfileValidationError(
        `route request field "${name}" must be a data property, not an accessor`,
      );
    }
    if (!descriptor.enumerable) {
      throw new ProfileValidationError(`route request field "${name}" must not be hidden`);
    }
    fields[name] = descriptor.value;
  }
  return fields;
}

/**
 * Descriptor-validate a caller-supplied flag set. Proxies, accessors,
 * hidden, symbol-keyed, unknown and non-boolean fields are rejected without
 * execution; a missing flag defaults to false. Flags are never read off a
 * prototype, so egress cannot be enabled by inherited state.
 */
function validateFlagSource(source: object): FeatureFlags {
  if (types.isProxy(source)) {
    throw new TypeError("feature flags proxy is not accepted");
  }
  if (Object.getOwnPropertySymbols(source).length > 0) {
    throw new TypeError("feature flags must not carry symbol-keyed fields");
  }
  for (const name of Object.getOwnPropertyNames(source)) {
    if (!(FLAG_FLAG_NAMES as readonly string[]).includes(name)) {
      throw new TypeError(`Unknown feature flag: ${name}`);
    }
  }
  const snapshot = {} as Record<FeatureFlagName, boolean>;
  for (const name of FLAG_FLAG_NAMES) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (descriptor === undefined) {
      snapshot[name] = false;
      continue;
    }
    if (!("value" in descriptor)) {
      throw new TypeError(`Feature flag ${name} must be a boolean, not an accessor`);
    }
    if (!descriptor.enumerable) {
      throw new TypeError(`Feature flag ${name} must not be hidden`);
    }
    if (typeof descriptor.value !== "boolean") {
      throw new TypeError(`Feature flag ${name} must be a boolean`);
    }
    snapshot[name] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

/** Own data-descriptor value of `key`, or undefined. Never invokes getters. */
function readOwnValue(obj: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}
