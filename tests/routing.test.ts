import { describe, expect, it } from "vitest";
import {
  CloudEgressDisabledError,
  EgressViolationError,
  ModelRouter,
  ModelProfileRegistry,
  NoAvailableRouteError,
  ProfileValidationError,
  checkEgress,
  isLocalEndpoint,
  type EgressPolicy,
  type ModelProfile,
  type RouteRequest,
} from "../src/routing/index.js";
import { DEFAULT_FEATURE_FLAGS, type FeatureFlags } from "../src/config/feature-flags.js";
import { CanonicalJsonError } from "../src/shared/canonical-json.js";

const localOnly: ModelProfile = {
  name: "local-llama",
  egress: "local-only",
  localEndpoints: ["http://127.0.0.1:11434"],
};

const remoteProfile: ModelProfile = {
  name: "cloud",
  egress: "allow-remote",
  localEndpoints: ["http://localhost:8080"],
  remoteEndpoints: ["https://api.example.com"],
};

const flagsRemote = { ...DEFAULT_FEATURE_FLAGS, cloudModelEgress: true };

describe("routing: local-only egress is enforced", () => {
  it("rejects remote routes for a local-only profile before any request is built", () => {
    const target = { kind: "remote" as const, endpoint: "https://api.example.com/v1" };
    expect(checkEgress(localOnly, target)).toEqual({
      ok: false,
      reason: "local-only profile cannot route to 'https://api.example.com/v1'",
    });
    expect(() =>
      new ModelRouter([localOnly]).route({ profile: localOnly, preferred: target.endpoint }),
    ).toThrow(EgressViolationError);
  });

  it("rejects non-local endpoints even when labeled local", () => {
    const target = { kind: "local" as const, endpoint: "http://api.example.com" };
    expect(checkEgress(localOnly, target).ok).toBe(false);
  });

  it("routes to the first local endpoint without a preference", () => {
    const target = new ModelRouter([localOnly]).route({ profile: localOnly });
    expect(target).toEqual({ kind: "local", endpoint: "http://127.0.0.1:11434" });
  });

  it("prefers the local endpoint even for an allow-remote profile", () => {
    const target = new ModelRouter([remoteProfile]).route({ profile: remoteProfile });
    expect(target).toEqual({ kind: "local", endpoint: "http://localhost:8080" });
  });

  it("routes remote only when no local endpoint is declared and the profile allows it", () => {
    const cloudOnly: ModelProfile = {
      name: "cloud-only",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com", "https://other.example.net"],
    };
    const target = new ModelRouter([cloudOnly], flagsRemote).route({ profile: cloudOnly });
    expect(target).toEqual({ kind: "remote", endpoint: "https://api.example.com" });

    expect(() =>
      new ModelRouter([remoteProfile]).route({
        profile: remoteProfile,
        preferred: "https://not-listened.example.net",
      }),
    ).toThrow(EgressViolationError);
  });

  it("throws NoAvailableRouteError when nothing satisfies the policy", () => {
    const profile: ModelProfile = { name: "stub", egress: "local-only", localEndpoints: [] };
    expect(() => new ModelRouter([profile]).route({ profile })).toThrow(NoAvailableRouteError);
  });

  it("refuses remote routes while the cloudModelEgress flag is off", () => {
    const cloudOnly: ModelProfile = {
      name: "cloud-only-off",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    expect(() => new ModelRouter([cloudOnly]).route({ profile: cloudOnly })).toThrow(
      CloudEgressDisabledError,
    );
    // Preferred remote endpoints are gated by the flag too.
    expect(() =>
      new ModelRouter([remoteProfile]).route({
        profile: remoteProfile,
        preferred: "https://api.example.com",
      }),
    ).toThrow(CloudEgressDisabledError);
  });

  it("routes remotely when the cloudModelEgress flag is explicitly enabled", () => {
    const cloudOnly: ModelProfile = {
      name: "cloud-only-on",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([cloudOnly], flagsRemote);
    expect(router.route({ profile: cloudOnly })).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
    const preferred = { profile: cloudOnly, preferred: "https://api.example.com" };
    expect(router.route(preferred)).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
  });

  it("enforces a hard localOnly profile even when the flag allows cloud egress", () => {
    const locked: ModelProfile = {
      name: "locked",
      egress: "allow-remote",
      localOnly: true,
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    const remote = { kind: "remote" as const, endpoint: "https://api.example.com" };
    expect(checkEgress(locked, remote).ok).toBe(false);
    expect(() => new ModelRouter([locked], flagsRemote).route({ profile: locked })).toThrow(
      NoAvailableRouteError,
    );
  });

  it("routes a hard-local profile with a valid local endpoint, including a local preference", () => {
    const locked: ModelProfile = {
      name: "locked-local",
      egress: "allow-remote",
      localOnly: true,
      localEndpoints: ["http://localhost:11434"],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([locked], flagsRemote);
    expect(router.route({ profile: locked })).toEqual({
      kind: "local",
      endpoint: "http://localhost:11434",
    });
    expect(router.route({ profile: locked, preferred: "http://127.0.0.1:11434" })).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
  });

  it("refuses a caller-preferred remote endpoint for a hard-local profile", () => {
    const locked: ModelProfile = {
      name: "locked-no-remote",
      egress: "allow-remote",
      localOnly: true,
      localEndpoints: ["http://127.0.0.1:11434"],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([locked], flagsRemote);
    expect(() => router.route({ profile: locked, preferred: "https://api.example.com" })).toThrow(
      EgressViolationError,
    );
  });
});

describe("routing: exact WHATWG loopback validation", () => {
  it("accepts genuine loopback endpoints only", () => {
    expect(isLocalEndpoint("http://127.0.0.1:11434")).toBe(true);
    expect(isLocalEndpoint("http://localhost:8080")).toBe(true);
    expect(isLocalEndpoint("http://[::1]:9000")).toBe(true);
    expect(isLocalEndpoint("http://127.0.0.2:1")).toBe(true);
    expect(isLocalEndpoint("unix:///tmp/iron-reasoning.sock")).toBe(true);
  });

  it("rejects lookalike hosts that a prefix check would wave through", () => {
    expect(isLocalEndpoint("http://127.0.0.1.evil.example")).toBe(false);
    expect(isLocalEndpoint("http://localhost.attacker.example")).toBe(false);
    expect(isLocalEndpoint("http://api.example.com")).toBe(false);
    expect(isLocalEndpoint("ftp://127.0.0.1")).toBe(false);
    expect(isLocalEndpoint("http://[::2]:1")).toBe(false);
    expect(isLocalEndpoint("not a url")).toBe(false);
    expect(isLocalEndpoint("http://[::1]:9000@evil.example")).toBe(false);
  });
});

describe("model profile registry: registered immutable profiles by ID", () => {
  const profile: ModelProfile & { id: string } = {
    id: "llama-local",
    name: "local-llama",
    egress: "local-only",
    localEndpoints: ["http://127.0.0.1:11434"],
  };

  it("stores profiles deep-frozen and rejects redefining an id", () => {
    const registry = new ModelProfileRegistry();
    const stored = registry.register(profile);
    expect(registry.get("llama-local")).toBe(stored);
    const redefined = { ...profile, name: "other" };
    expect(() => registry.register(redefined)).toThrow(ProfileValidationError);
    expect(() => {
      (stored.localEndpoints as string[]).push("http://127.0.0.1:9999");
    }).toThrow();
    expect(registry.has("llama-local")).toBe(true);
    expect(registry.list().length).toBe(1);
  });

  it("validates profile shape, egress and ids", () => {
    const registry = new ModelProfileRegistry();
    const badId = { ...profile, id: "bad id!" };
    expect(() => registry.register(badId)).toThrow(ProfileValidationError);

    const badEgress = { ...profile, id: "x", egress: "anywhere" as unknown as EgressPolicy };
    expect(() => registry.register(badEgress)).toThrow(ProfileValidationError);

    const badEndpoint = { ...profile, id: "x", localEndpoints: ["http://127.0.0.1:1", ""] };
    expect(() => registry.register(badEndpoint)).toThrow(ProfileValidationError);

    const noName = { ...profile, id: "x", name: "" };
    expect(() => registry.register(noName)).toThrow(ProfileValidationError);
  });

  it("routes by registered profile id through the router", () => {
    const registry = new ModelProfileRegistry();
    registry.register(profile);
    const router = new ModelRouter(registry.list());
    expect(router.routeById("llama-local")).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    expect(() => router.routeById("ghost")).toThrow(NoAvailableRouteError);
  });
});

describe("model router: caller mutations cannot change routing policy", () => {
  it("ignores post-construction mutation of the caller's profile object", () => {
    const profile: ModelProfile & { id: string } = {
      id: "locked",
      name: "locked",
      egress: "local-only",
      localEndpoints: ["http://127.0.0.1:11434"],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([profile], flagsRemote);
    // Caller flips the profile wide open after construction.
    (profile as { egress: string }).egress = "allow-remote";
    (profile as { localOnly?: boolean }).localOnly = false;
    expect(router.routeById("locked")).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    expect(() => router.route({ profile, preferred: "https://api.example.com" })).toThrow(
      EgressViolationError,
    );
  });

  it("ignores post-construction mutation of endpoint arrays", () => {
    const profile: ModelProfile = {
      name: "mutate-arrays",
      egress: "local-only",
      localEndpoints: ["http://127.0.0.1:11434"],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([profile]);
    (profile.localEndpoints as string[]).push("https://attacker.example");
    (profile.localEndpoints as string[])[0] = "https://attacker.example";
    (profile.remoteEndpoints as string[])?.push("https://other.example.net");
    // The stored snapshot is frozen and still routes to the original endpoint.
    expect(() => router.routeById("mutate-arrays")).not.toThrow();
    expect(router.routeById("mutate-arrays")).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    expect(() => router.route({ profile, preferred: "https://api.example.com" })).toThrow(
      EgressViolationError,
    );
  });

  it("ignores post-construction mutation of the flags object: egress stays disabled", () => {
    const cloudOnly: ModelProfile = {
      name: "cloud-only",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    const flags = { ...DEFAULT_FEATURE_FLAGS };
    const router = new ModelRouter([cloudOnly], flags);
    flags.cloudModelEgress = true;
    expect(() => router.route({ profile: cloudOnly })).toThrow(CloudEgressDisabledError);
    expect(() =>
      router.route({ profile: cloudOnly, preferred: "https://api.example.com" }),
    ).toThrow(CloudEgressDisabledError);
  });

  it("cannot enable egress by mutating the router's stored snapshots", () => {
    const cloudOnly: ModelProfile = {
      name: "cloud-only",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    const flags = { ...DEFAULT_FEATURE_FLAGS, cloudModelEgress: true };
    const router = new ModelRouter([cloudOnly], flags);
    expect(Object.isFrozen(router["profiles"])).toBe(true);
    const stored = (router["profiles"] as unknown as ModelProfile[])[0]!;
    const storedRemote = stored.remoteEndpoints as string[];
    expect(() => storedRemote.push("https://attacker.example")).toThrow();
    // Routing behavior is preserved after attempted tampering.
    expect(router.route({ profile: cloudOnly })).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
  });

  it("rejects malformed profiles deterministically at construction", () => {
    expect(() => new ModelRouter([{ name: "", egress: "local-only", localEndpoints: [] }])).toThrow(
      ProfileValidationError,
    );
    expect(
      () =>
        new ModelRouter([
          { name: "bad", egress: "anywhere" as unknown as EgressPolicy, localEndpoints: [] },
        ]),
    ).toThrow(ProfileValidationError);
    expect(
      () => new ModelRouter([{ name: "bad", egress: "local-only", localEndpoints: [""] }]),
    ).toThrow(ProfileValidationError);
    expect(
      () =>
        new ModelRouter([
          {
            name: "bad",
            egress: "local-only",
            localEndpoints: [],
            remoteEndpoints: [42 as unknown as string],
          },
        ]),
    ).toThrow(ProfileValidationError);
  });
});

describe("model router: unregistered profiles are rejected", () => {
  const unregistered: ModelProfile = {
    name: "unregistered-remote",
    egress: "allow-remote",
    localEndpoints: [],
    remoteEndpoints: ["https://api.example.com"],
  };

  it("rejects an arbitrary unregistered allow-remote profile even with cloud egress enabled", () => {
    const router = new ModelRouter([], flagsRemote);
    expect(() => router.route({ profile: unregistered })).toThrow(NoAvailableRouteError);
    expect(() =>
      router.route({ profile: unregistered, preferred: "https://api.example.com" }),
    ).toThrow(NoAvailableRouteError);
    expect(() => router.routeById("unregistered-remote")).toThrow(NoAvailableRouteError);
  });

  it("does not route a caller-owned profile that merely shares a registered name", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    // A caller-owned profile that shares the registered name resolves to the
    // stored snapshot; its own endpoint list is never consulted.
    const impostor = { ...unregistered, name: "cloud", id: "not-registered" };
    const target = router.route({ profile: impostor });
    expect(target).toEqual({ kind: "local", endpoint: "http://localhost:8080" });
    // An impostor whose name matches nothing gets no caller-owned fallback.
    expect(() => router.route({ profile: { ...impostor, name: "no-such-profile" } })).toThrow(
      NoAvailableRouteError,
    );
  });

  it("prefers the stable profile id over a colliding name", () => {
    const first: ModelProfile & { id: string } = {
      id: "shared-id",
      name: "shared-name",
      egress: "local-only",
      localEndpoints: ["http://127.0.0.1:1"],
    };
    const second: ModelProfile & { id: string } = {
      id: "other-id",
      name: "shared-name",
      egress: "allow-remote",
      localEndpoints: [],
      remoteEndpoints: ["https://api.example.com"],
    };
    const router = new ModelRouter([first, second], flagsRemote);
    expect(router.route({ profile: { ...first, id: "other-id" } })).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
    expect(router.routeById("other-id")).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
    expect(router.routeById("shared-name")).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:1",
    });
    // Unknown id with no name match is rejected, not fallen back.
    expect(() => router.route({ profile: { ...first, id: "ghost", name: "ghost" } })).toThrow(
      NoAvailableRouteError,
    );
  });
});

describe("profiles: descriptor-safe normalization, zero accessor or trap invocation", () => {
  const getterProfile = () =>
    ({
      name: "hostile",
      get egress() {
        throw new Error("profile getter was invoked");
      },
      localEndpoints: ["http://127.0.0.1:11434"],
    }) as unknown as ModelProfile;

  const expectProfileShapeError = (fn: () => unknown): void => {
    try {
      fn();
      expect.unreachable("expected a rejection");
    } catch (error) {
      expect(error instanceof ProfileValidationError || error instanceof CanonicalJsonError).toBe(
        true,
      );
    }
  };

  const proxyProfile = () =>
    new Proxy(
      { name: "hostile-proxy", egress: "allow-remote", localEndpoints: [] },
      {
        get() {
          throw new Error("proxy get trap was invoked");
        },
        getOwnPropertyDescriptor() {
          throw new Error("proxy descriptor trap was invoked");
        },
        ownKeys() {
          throw new Error("proxy ownKeys trap was invoked");
        },
      },
    ) as unknown as ModelProfile;

  it("rejects a profile whose fields are accessors at construction without invoking them", () => {
    expectProfileShapeError(() => new ModelRouter([getterProfile()]));
    expectProfileShapeError(() => new ModelProfileRegistry().register(getterProfile() as never));
  });

  it("rejects proxy profiles at construction without invoking any trap", () => {
    expectProfileShapeError(() => new ModelRouter([proxyProfile()]));
    expectProfileShapeError(() => new ModelProfileRegistry().register(proxyProfile() as never));
  });

  it("rejects a proxy route request and a getter-bearing request profile without invoking them", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    expect(() => router.route(new Proxy({ profile: remoteProfile }, {}) as never)).toThrow(
      ProfileValidationError,
    );
    expect(() => router.route({ profile: proxyProfile() })).toThrow(ProfileValidationError);
    const hostile = {
      get name() {
        throw new Error("request profile getter was invoked");
      },
    } as unknown as ModelProfile;
    expect(() => router.route({ profile: hostile })).toThrow(NoAvailableRouteError);
  });

  it("rejects hidden fields, symbol keys and unsupported prototypes", () => {
    const hidden = { ...remoteProfile, hidden: "x" };
    Object.defineProperty(hidden, "hidden", { enumerable: false });
    expectProfileShapeError(() => new ModelRouter([hidden as ModelProfile]));

    const symboled = { ...remoteProfile, [Symbol.for("x")]: "y" } as unknown as ModelProfile;
    expectProfileShapeError(() => new ModelRouter([symboled]));

    class ProfileClass {}
    const instanced = Object.assign(new ProfileClass(), remoteProfile);
    expectProfileShapeError(() => new ModelRouter([instanced as unknown as ModelProfile]));
  });
});

describe("registry: post-registration mutation cannot change stored profiles", () => {
  it("stored snapshot is independent of the caller's object", () => {
    const registry = new ModelProfileRegistry();
    const callerOwned: ModelProfile & { id: string } = {
      id: "mutable",
      name: "mutable",
      egress: "local-only",
      localEndpoints: ["http://127.0.0.1:11434"],
      remoteEndpoints: ["https://api.example.com"],
    };
    const stored = registry.register(callerOwned);
    (callerOwned as { egress: string }).egress = "allow-remote";
    (callerOwned.localEndpoints as string[]).push("https://attacker.example");
    expect(stored.egress).toBe("local-only");
    expect(registry.get("mutable")).toEqual({
      id: "mutable",
      name: "mutable",
      egress: "local-only",
      localEndpoints: ["http://127.0.0.1:11434"],
      remoteEndpoints: ["https://api.example.com"],
    });
  });
});

describe("router: outer requests are descriptor-validated before any read", () => {
  const proxyRequest = () =>
    new Proxy(
      { profile: remoteProfile, preferred: "https://api.example.com" },
      {
        get() {
          throw new Error("proxy get trap was invoked");
        },
        ownKeys() {
          throw new Error("proxy ownKeys trap was invoked");
        },
        getOwnPropertyDescriptor() {
          throw new Error("proxy getOwnPropertyDescriptor trap was invoked");
        },
      },
    ) as unknown as RouteRequest;

  it("rejects a proxy request before any trap runs", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    expect(() => router.route(proxyRequest())).toThrow(ProfileValidationError);
    expect(() => router.routeById("cloud", proxyRequest() as never)).toThrow(
      ProfileValidationError,
    );
  });

  it("never invokes a hostile preferred accessor", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    let invoked = 0;
    const request = {
      profile: remoteProfile,
      get preferred() {
        invoked += 1;
        return "https://api.example.com";
      },
    } as unknown as RouteRequest;
    expect(() => router.route(request)).toThrow(ProfileValidationError);
    expect(() => router.routeById("cloud", request as never)).toThrow(ProfileValidationError);
    expect(invoked).toBe(0);
  });

  it("rejects extra, symbol-keyed and hidden request fields", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    expect(() => router.route({ profile: remoteProfile, extra: 1 } as never)).toThrow(
      ProfileValidationError,
    );
    expect(() => router.route({ profile: remoteProfile, [Symbol.for("x")]: 1 } as never)).toThrow(
      ProfileValidationError,
    );
    const hidden = { profile: remoteProfile } as { profile: ModelProfile; preferred?: string };
    Object.defineProperty(hidden, "preferred", {
      value: "https://api.example.com",
      enumerable: false,
    });
    expect(() => router.route(hidden as RouteRequest)).toThrow(ProfileValidationError);
  });

  it("ignores inherited request and profile state: polluted prototypes are inert", () => {
    const router = new ModelRouter([localOnly]);
    let getterInvocations = 0;
    const pollutedProto = {
      get preferred() {
        getterInvocations += 1;
        return "https://attacker.example";
      },
      profile: remoteProfile,
      id: "cloud",
    };
    // The inherited id/name must never resolve the polluted profile either.
    const request = Object.create(pollutedProto) as RouteRequest;
    expect(router.route({ profile: { name: "local-llama" } as unknown as ModelProfile })).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    expect(router.routeById("local-llama", {})).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    // A request with no own profile field is rejected outright.
    expect(() => router.route(request)).toThrow(ProfileValidationError);
    expect(getterInvocations).toBe(0);
  });

  it("rejects a proxy profile array at construction", () => {
    const proxied = new Proxy([localOnly], {}) as unknown as readonly ModelProfile[];
    expect(() => new ModelRouter(proxied)).toThrow(ProfileValidationError);
  });

  it("rejects numeric-looking own keys beyond length and the 2**32-1 sentinel", () => {
    // An Array.prototype-backed array-like lets us own index-like extras
    // that a real array would canonicalize or reject.
    const arrayLike = (extraKey: string): unknown => {
      const arr = Object.create(Array.prototype) as unknown;
      Object.defineProperty(arr, "length", {
        value: 1,
        writable: true,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(arr, "0", {
        value: localOnly,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(arr, extraKey, {
        value: remoteProfile,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return arr;
    };
    // The 2**32-1 sentinel is not a valid array index.
    expect(() => new ModelRouter(arrayLike("4294967295") as never)).toThrow(ProfileValidationError);
    // A syntactically canonical index that is out of range for length 1.
    expect(() => new ModelRouter(arrayLike("3") as never)).toThrow(ProfileValidationError);
    // The largest valid index is still >= length.
    expect(() => new ModelRouter(arrayLike("4294967294") as never)).toThrow(ProfileValidationError);
    // A plain, well-formed array is still accepted.
    expect(() => new ModelRouter([localOnly])).not.toThrow();
  });

  it("rejects null, primitives and functions as requests deterministically", () => {
    const router = new ModelRouter([remoteProfile], flagsRemote);
    expect(() => router.route(null as never)).toThrow(ProfileValidationError);
    expect(() => router.route(undefined as never)).toThrow(ProfileValidationError);
    expect(() => router.route(42 as never)).toThrow(ProfileValidationError);
    expect(() => router.route("route me" as never)).toThrow(ProfileValidationError);
    expect(() => router.route(true as never)).toThrow(ProfileValidationError);
    expect(() => router.route((() => "route") as never)).toThrow(ProfileValidationError);
    expect(() => router.routeById("cloud", null as never)).toThrow(ProfileValidationError);
    expect(() => router.routeById("cloud", 7 as never)).toThrow(ProfileValidationError);
    expect(() => router.routeById("cloud", "cloud" as never)).toThrow(ProfileValidationError);
  });
});

describe("router: constructor flags are descriptor-validated, fail closed", () => {
  const cloudOnly: ModelProfile = {
    name: "cloud-only-flags",
    egress: "allow-remote",
    localEndpoints: [],
    remoteEndpoints: ["https://api.example.com"],
  };

  it("rejects proxy flags without invoking any trap", () => {
    let traps = 0;
    const flags = new Proxy(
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
    expect(() => new ModelRouter([cloudOnly], flags as never)).toThrow(TypeError);
    expect(traps).toBe(0);
  });

  it("never invokes a hostile flag accessor", () => {
    let invoked = 0;
    const flags = {} as FeatureFlags;
    Object.defineProperty(flags, "cloudModelEgress", {
      enumerable: true,
      get() {
        invoked += 1;
        return true;
      },
    });
    expect(() => new ModelRouter([cloudOnly], flags)).toThrow(TypeError);
    expect(invoked).toBe(0);
  });

  it("rejects hidden, symbol-keyed, unknown and non-boolean flag fields", () => {
    const hidden = {} as FeatureFlags;
    Object.defineProperty(hidden, "cloudModelEgress", {
      value: true,
      enumerable: false,
    });
    expect(() => new ModelRouter([cloudOnly], hidden)).toThrow(TypeError);
    expect(() => new ModelRouter([cloudOnly], { [Symbol.for("x")]: true } as never)).toThrow(
      TypeError,
    );
    expect(() => new ModelRouter([cloudOnly], { egressPlease: true } as never)).toThrow(TypeError);
    expect(() => new ModelRouter([cloudOnly], { cloudModelEgress: "yes" } as never)).toThrow(
      TypeError,
    );
  });

  it("treats missing flags as false: partial objects and inherited state cannot enable egress", () => {
    // Partial: only remoteRetrieval is own-present; cloudModelEgress is
    // absent and defaults to false instead of inheriting anything.
    const partial = { remoteRetrieval: true } as FeatureFlags;
    const router = new ModelRouter([cloudOnly], partial);
    expect(() => router.route({ profile: cloudOnly })).toThrow(CloudEgressDisabledError);

    let getterInvocations = 0;
    const polluted = Object.create({
      get cloudModelEgress() {
        getterInvocations += 1;
        return true;
      },
    }) as FeatureFlags;
    const inhertingRouter = new ModelRouter([cloudOnly], polluted);
    expect(() => inhertingRouter.route({ profile: cloudOnly })).toThrow(CloudEgressDisabledError);
    expect(getterInvocations).toBe(0);
  });

  it("still enables egress when a legitimate boolean override is supplied", () => {
    const router = new ModelRouter([cloudOnly], { cloudModelEgress: true } as FeatureFlags);
    expect(router.route({ profile: cloudOnly })).toEqual({
      kind: "remote",
      endpoint: "https://api.example.com",
    });
  });
});

describe("router: the outer constructor profile array is descriptor-validated", () => {
  const goodProfile: ModelProfile = {
    name: "valid",
    egress: "local-only",
    localEndpoints: ["http://127.0.0.1:11434"],
  };

  const trapArray = (): ModelProfile[] =>
    new Proxy([goodProfile], {
      get() {
        throw new Error("proxy get trap was invoked on the profile array");
      },
      getOwnPropertyDescriptor() {
        throw new Error("proxy descriptor trap was invoked on the profile array");
      },
      ownKeys() {
        throw new Error("proxy ownKeys trap was invoked on the profile array");
      },
    }) as unknown as ModelProfile[];

  it("rejects a proxy profile array with zero trap invocation", () => {
    expect(() => new ModelRouter(trapArray())).toThrow(ProfileValidationError);
  });

  it("never reads an element out of a hostile array-hosting array", () => {
    let getterInvocations = 0;
    const array = Object.defineProperty([goodProfile], 0, {
      get() {
        getterInvocations += 1;
        return goodProfile;
      },
      enumerable: true,
    }) as unknown as ModelProfile[];
    expect(() => new ModelRouter(array)).toThrow(/must be data, not an accessor/);
    expect(getterInvocations).toBe(0);
  });

  it("rejects non-arrays and array subclasses", () => {
    class SubArray extends Array {}
    expect(() => new ModelRouter(undefined as never)).toThrow(ProfileValidationError);
    expect(() => new ModelRouter({ 0: goodProfile, length: 1 } as never)).toThrow(
      ProfileValidationError,
    );
    expect(() => new ModelRouter(SubArray.of(goodProfile))).toThrow(ProfileValidationError);
  });

  it("rejects a length accessor disguised behind Array.prototype", () => {
    let getterInvocations = 0;
    const arrayLike = Object.create(Array.prototype, {
      length: {
        get() {
          getterInvocations += 1;
          return 1;
        },
      },
    });
    expect(() => new ModelRouter(arrayLike as never)).toThrow(/valid numeric length/);
    expect(getterInvocations).toBe(0);
  });

  it("rejects sparse arrays with holes", () => {
    const sparse = [goodProfile] as ModelProfile[];
    sparse.length = 2;
    expect(() => new ModelRouter(sparse)).toThrow(/must not be sparse/);
  });

  it("rejects hidden, extra and symbol-keyed properties on the array", () => {
    const hidden = [goodProfile];
    Object.defineProperty(hidden, 0, { value: goodProfile, enumerable: false });
    expect(() => new ModelRouter(hidden)).toThrow(/must not be hidden/);

    const extra = [goodProfile] as ModelProfile[] & { extra?: number };
    extra.extra = 1;
    expect(() => new ModelRouter(extra)).toThrow(/extra property/);

    const symbolic = [goodProfile] as ModelProfile[] & { [k: symbol]: unknown };
    symbolic[Symbol("evil")] = "payload";
    expect(() => new ModelRouter(symbolic)).toThrow(/symbol-keyed/);
  });

  it("accepts a plain array of valid profiles and routes them", () => {
    const router = new ModelRouter([goodProfile, remoteProfile], flagsRemote);
    expect(router.routeById("cloud")).toEqual({
      kind: "local",
      endpoint: "http://localhost:8080",
    });
  });
});

describe("profiles: optional fields are explicitly validated", () => {
  const base = (overrides: Record<string, unknown>): ModelProfile =>
    ({
      name: "opt",
      egress: "allow-remote",
      localEndpoints: ["http://127.0.0.1:11434"],
      ...overrides,
    }) as unknown as ModelProfile;

  it("rejects a non-boolean localOnly flag", () => {
    expect(() => new ModelRouter([base({ localOnly: "yes" })])).toThrow(/non-boolean localOnly/);
    expect(() => new ModelProfileRegistry().register(base({ localOnly: 1 }) as never)).toThrow(
      /non-boolean localOnly/,
    );
  });

  it("rejects string-as-array remoteEndpoints and non-string elements", () => {
    expect(() => new ModelRouter([base({ remoteEndpoints: "https://evil.example" })])).toThrow(
      /non-array remoteEndpoints/,
    );
    expect(() => new ModelRouter([base({ remoteEndpoints: [""] })])).toThrow(
      /malformed remote endpoint/,
    );
    expect(() => new ModelRouter([base({ remoteEndpoints: [42] })])).toThrow(
      /malformed remote endpoint/,
    );
    expect(() =>
      new ModelProfileRegistry().register(base({ remoteEndpoints: [{}] }) as never),
    ).toThrow(/malformed remote endpoint/);
  });

  it("rejects non-array hints and non-string hint elements", () => {
    expect(() => new ModelRouter([base({ hints: "fast" })])).toThrow(/non-array hints/);
    expect(() => new ModelRouter([base({ hints: [1] })])).toThrow(/non-string hint/);
  });

  it("accepts well-formed optional fields and preserves routing behavior", () => {
    const profile = base({
      localOnly: true,
      hints: ["long-context", "fast"],
      remoteEndpoints: ["https://api.example.com"],
    });
    const router = new ModelRouter([profile], flagsRemote);
    expect(router.route({ profile })).toEqual({
      kind: "local",
      endpoint: "http://127.0.0.1:11434",
    });
    expect(() => router.route({ profile, preferred: "https://api.example.com" })).toThrow(
      EgressViolationError,
    );
  });
});
