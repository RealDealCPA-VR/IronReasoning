import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEATURE_FLAGS,
  resolveFeatureFlags,
  requireFlag,
  type FlagOverride,
  type FeatureFlags,
} from "../src/config/feature-flags.js";

describe("feature flags", () => {
  it("defaults every flag off: local-only, no egress, no auto promotion, no fallback", () => {
    expect(DEFAULT_FEATURE_FLAGS).toEqual({
      cloudModelEgress: false,
      remoteRetrieval: false,
      optimizerAutoPromotion: false,
      distillationWriteback: false,
      checkpointPersistence: false,
      ordinaryFallback: false,
      localModelExecution: false,
    });
    expect(Object.isFrozen(DEFAULT_FEATURE_FLAGS)).toBe(true);
  });

  it("applies explicit boolean overrides and rejects anything else", () => {
    expect(resolveFeatureFlags({ cloudModelEgress: true }).cloudModelEgress).toBe(true);
    expect(() => resolveFeatureFlags({ cloudModelEgress: "yes" as unknown as boolean })).toThrow(
      /must be a boolean/,
    );
    expect(() => resolveFeatureFlags({ egressPlease: true })).toThrow(/Unknown feature flag/);
  });

  it("requireFlag refuses disabled actions with the local-only default message", () => {
    const flags = resolveFeatureFlags();
    expect(() => requireFlag(flags, "cloudModelEgress", "route to cloud model")).toThrow(
      /cloudModelEgress is disabled \(fail-closed\)/,
    );
    expect(() =>
      requireFlag(resolveFeatureFlags({ remoteRetrieval: true }), "remoteRetrieval", "x"),
    ).not.toThrow();
  });

  it("always returns an immutable resolution, including no-overrides and empty-overrides paths", () => {
    expect(Object.isFrozen(resolveFeatureFlags())).toBe(true);
    expect(Object.isFrozen(resolveFeatureFlags({}))).toBe(true);
    expect(Object.isFrozen(resolveFeatureFlags({ cloudModelEgress: true }))).toBe(true);
    expect(() => {
      (resolveFeatureFlags() as { cloudModelEgress: boolean }).cloudModelEgress = true;
    }).toThrow();
    expect(() => {
      (resolveFeatureFlags({}) as { remoteRetrieval: boolean }).remoteRetrieval = true;
    }).toThrow();
    expect(() => {
      (
        resolveFeatureFlags({ ordinaryFallback: true }) as { ordinaryFallback: boolean }
      ).ordinaryFallback = false;
    }).toThrow();
  });

  it("defaults are not caller-mutable: mutating a resolution never changes the base", () => {
    const first = resolveFeatureFlags({ cloudModelEgress: true });
    expect(first.cloudModelEgress).toBe(true);
    expect(DEFAULT_FEATURE_FLAGS.cloudModelEgress).toBe(false);
    // Repeated resolutions start from safe defaults every time.
    expect(resolveFeatureFlags().cloudModelEgress).toBe(false);
    expect(DEFAULT_FEATURE_FLAGS).toEqual({
      cloudModelEgress: false,
      remoteRetrieval: false,
      optimizerAutoPromotion: false,
      distillationWriteback: false,
      checkpointPersistence: false,
      ordinaryFallback: false,
      localModelExecution: false,
    });
  });
});

describe("feature flags: descriptor-safe resolution, zero accessor or trap invocation", () => {
  it("rejects proxy overrides before any trap runs", () => {
    let traps = 0;
    const overrides = new Proxy(
      { cloudModelEgress: true },
      {
        get() {
          traps += 1;
          return true;
        },
        getOwnPropertyDescriptor() {
          traps += 1;
          return undefined;
        },
        ownKeys() {
          traps += 1;
          return [];
        },
      },
    );
    expect(() => resolveFeatureFlags(overrides as never)).toThrow();
    expect(traps).toBe(0);
  });

  it("rejects accessor, hidden, symbol-keyed and unknown override fields", () => {
    let invoked = 0;
    const accessor = {} as Record<string, unknown>;
    Object.defineProperty(accessor, "cloudModelEgress", {
      enumerable: true,
      get() {
        invoked += 1;
        return true;
      },
    });
    expect(() => resolveFeatureFlags(accessor as never)).toThrow(/must be a boolean/);
    expect(invoked).toBe(0);

    const hidden = {} as Record<string, unknown>;
    Object.defineProperty(hidden, "cloudModelEgress", { value: true, enumerable: false });
    expect(() => resolveFeatureFlags(hidden as never)).toThrow(/must not be hidden/);

    expect(() => resolveFeatureFlags({ [Symbol.for("x")]: true } as never)).toThrow(/symbol-keyed/);
    expect(() => resolveFeatureFlags({ egressPlease: true } as never)).toThrow(
      /Unknown feature flag/,
    );
    expect(() => resolveFeatureFlags({ cloudModelEgress: "yes" as unknown as boolean })).toThrow(
      /must be a boolean/,
    );
  });

  it("partial overrides leave unlisted flags false, never inherited state", () => {
    let getterInvocations = 0;
    const polluted = Object.create({
      get cloudModelEgress() {
        getterInvocations += 1;
        return true;
      },
    }) as FlagOverride;
    const resolved = resolveFeatureFlags(polluted);
    expect(resolved.cloudModelEgress).toBe(false);
    expect(getterInvocations).toBe(0);

    const partial = resolveFeatureFlags({ cloudModelEgress: true } as FlagOverride);
    expect(partial.cloudModelEgress).toBe(true);
    expect(partial.remoteRetrieval).toBe(false);
    expect(partial.ordinaryFallback).toBe(false);
  });

  it("requireFlag fails closed on accessor and inherited state", () => {
    let invoked = 0;
    const accessorFlags = {} as FeatureFlags;
    Object.defineProperty(accessorFlags, "cloudModelEgress", {
      enumerable: true,
      get() {
        invoked += 1;
        return true;
      },
    });
    expect(() => requireFlag(accessorFlags, "cloudModelEgress", "x")).toThrow();
    expect(invoked).toBe(0);
    const inheritedFlags = Object.create({ cloudModelEgress: true }) as FeatureFlags;
    expect(() => requireFlag(inheritedFlags, "cloudModelEgress", "x")).toThrow();
    expect(() =>
      requireFlag(resolveFeatureFlags({ cloudModelEgress: true }), "cloudModelEgress", "x"),
    ).not.toThrow();
  });
});
