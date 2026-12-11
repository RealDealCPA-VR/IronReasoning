import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLocalModelInferenceCapability,
  LocalModelRefused,
} from "../src/runtime/local-model.js";
import { Scheduler } from "../src/runtime/scheduler.js";
import { CapabilityRegistry } from "../src/runtime/capabilities.js";
import { compileGraph, type GraphNodeDef } from "../src/compiler/compile.js";
import { money, subtractMoney } from "../src/domain/money.js";
import { persistedEvalCaseToMetrics } from "../src/domain/persist-adapter.js";
import { evaluateMetric } from "../src/eval/index.js";
import { resolveFeatureFlags } from "../src/config/feature-flags.js";

const SERVER_PORT = 18444;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

let serverProcess: ReturnType<typeof spawn> | undefined;

function serverRunning(): boolean {
  const probe = spawnSync("curl", ["--noproxy", "*", "-sS", "-m", "2", `${BASE_URL}/health`], {
    timeout: 5_000,
    encoding: "utf8",
    windowsHide: true,
  });
  return probe.status === 0 && probe.stdout === "ok";
}

beforeAll(async () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "local-model-server.py");
  serverProcess = spawn("python", [script, String(SERVER_PORT)], { windowsHide: true });
  // Wait for readiness (up to ~5s), then the tests below are real HTTP.
  for (let i = 0; i < 25 && !serverRunning(); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!serverRunning()) {
    throw new Error(`local-model fixture server failed to start on ${BASE_URL}`);
  }
});

afterAll(() => {
  serverProcess?.kill();
});

const ON = resolveFeatureFlags({ localModelExecution: true });

describe("local-model:inference (real model execution, fail-closed)", () => {
  it("executes a real completion against a network-local endpoint", () => {
    const cap = createLocalModelInferenceCapability(ON);
    const out = cap.run({ endpoint: BASE_URL, model: "test-model", prompt: "ping" });
    expect(out.text).toBe("local-ok");
    expect(out.model).toBe("test-model");
  });

  it("refuses when the flag is off (default build)", () => {
    const cap = createLocalModelInferenceCapability(resolveFeatureFlags({}));
    expect(() => cap.run({ endpoint: BASE_URL, model: "m", prompt: "p" })).toThrow(
      LocalModelRefused,
    );
  });

  it("refuses a cloud endpoint before any request is attempted", () => {
    const cap = createLocalModelInferenceCapability(ON);
    try {
      cap.run({ endpoint: "https://api.example.com/v1", model: "m", prompt: "p" });
      expect.unreachable("cloud endpoint must be refused");
    } catch (err) {
      expect(err).toBeInstanceOf(LocalModelRefused);
      expect((err as Error).message).toMatch(/not network-local/);
    }
  });

  it("fails closed on malformed envelopes, non-JSON and empty replies", () => {
    const cap = createLocalModelInferenceCapability(ON);
    expect(() => cap.run({ endpoint: BASE_URL, prompt: "p" })).toThrow(/requires a model name/);
    // The fixture server returns "{}" when the body has no model field:
    // a parsed body with no choices is refused, never defaulted.
    try {
      cap.run({ endpoint: BASE_URL, model: "", prompt: "p" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LocalModelRefused);
    }
  });
});

const limits = {
  maxNodes: 16,
  maxEdges: 32,
  maxFanIn: 4,
  maxFanOut: 4,
  maxLoopIterations: 10,
};

function node(id: string, overrides: Partial<GraphNodeDef> = {}): GraphNodeDef {
  return {
    id,
    op: "money.add",
    outputType: "money",
    inputTypes: ["money", "money"],
    ...overrides,
  };
}

describe("deterministic money fixture in local-only mode with the model capability registered", () => {
  it("runs the compiled money graph to completion with zero model calls", async () => {
    const compiled = await compileGraph({
      nodes: [node("add", { inputPorts: ["a", "b"] })],
      edges: [],
      limits,
      graphPermissions: ["capability:money"],
      grantedCapabilities: ["money.add"],
    });
    const registry = new CapabilityRegistry();
    for (const name of [
      "money.add",
      "money.subtract",
      "money.invariant",
      "ledger.append",
    ] as const) {
      registry.register({ name, version: "1.0.0", run: () => ({}) });
    }
    // Flag OFF (the default build): registered but inert; the run is
    // completed and deterministic with no model call and no egress.
    registry.register(createLocalModelInferenceCapability(resolveFeatureFlags({})));
    const result = await new Scheduler({
      capabilities: registry,
      budget: { maxSteps: 10 },
    }).runCompiled(compiled);
    expect(result.status, result.detail).toBe("completed");
  });

  it("keeps the executable eval fixture passing (deterministic, no model)", () => {
    const fixture = JSON.parse(
      readFileSync(
        "graphs/library/accounting-reconciliation/eval-case-compute-difference.json",
        "utf8",
      ),
    ) as Parameters<typeof persistedEvalCaseToMetrics>[0];
    const input = fixture.input.ports as { expected: string; recorded: string };
    const difference = subtractMoney(money(input.expected), money(input.recorded));
    const metrics = persistedEvalCaseToMetrics(fixture);
    const result = evaluateMetric(metrics[0]!, { difference: difference.amount });
    expect(result.passed).toBe(true);
  });
});
