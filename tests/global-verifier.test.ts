import { describe, expect, it } from "vitest";
import {
  DeterministicVerifier,
  GlobalVerifier,
  verifyDecimalInvariant,
  type ModelReviewer,
  type VerificationInput,
} from "../src/verify/index.js";

const baseInput: VerificationInput = {
  unit: { id: "u1" },
  evidenceIds: ["ev-1"],
  availableEvidenceIds: ["ev-1"],
};

function reviewer(
  name: string,
  impl: (input: VerificationInput) => Promise<{ passed: boolean; issues?: unknown[] }>,
): ModelReviewer {
  return { name, review: impl } as unknown as ModelReviewer;
}

describe("GlobalVerifier: asynchronous independent review", () => {
  it("invokes registered reviewers and aggregates their verdicts", async () => {
    let called = 0;
    const verifier = new GlobalVerifier([
      reviewer("r1", async () => {
        called += 1;
        return { passed: true, issues: [] };
      }),
    ]);
    const result = await verifier.verify(baseInput);
    expect(called).toBe(1);
    expect(result.passed).toBe(true);
  });

  it("fails closed when a registered reviewer fails, surfacing its issues", async () => {
    const verifier = new GlobalVerifier([
      reviewer("r1", async () => ({
        passed: false,
        issues: [{ kind: "model-review", unitId: "u1", message: "conclusion unsupported" }],
      })),
    ]);
    const result = await verifier.verify(baseInput);
    expect(result.passed).toBe(false);
    expect(result.issues.map((i) => i.message)).toContain("conclusion unsupported");
  });

  it("fails closed when a reviewer throws", async () => {
    const verifier = new GlobalVerifier([
      reviewer("boom", async () => {
        throw new Error("reviewer crashed");
      }),
    ]);
    const result = await verifier.verify(baseInput);
    expect(result.passed).toBe(false);
    expect(result.issues[0]?.message).toMatch(/threw an exception.*reviewer crashed/s);
  });

  it("fails closed on an unknown verdict shape", async () => {
    const verifier = new GlobalVerifier([
      reviewer("weird", async () => ({}) as { passed: boolean }),
    ]);
    const result = await verifier.verify(baseInput);
    expect(result.passed).toBe(false);
    expect(result.issues[0]?.message).toMatch(/unknown verdict/);
  });

  it("fails closed when model review is required but none is registered", async () => {
    const verifier = new GlobalVerifier();
    const result = await verifier.verify({
      ...baseInput,
      unit: { id: "u1", requiresModelReview: true },
    });
    expect(result.passed).toBe(false);
    expect(result.issues[0]?.kind).toBe("model-review");
  });

  it("still applies the deterministic checks alongside reviewers", async () => {
    const verifier = new GlobalVerifier([
      reviewer("r1", async () => ({ passed: true, issues: [] })),
    ]);
    const result = await verifier.verify({ ...baseInput, availableEvidenceIds: [] });
    expect(result.passed).toBe(false);
    expect(result.issues.map((i) => i.kind)).toContain("evidence-presence");
  });
});

describe("decimal invariant verification: normalized numeric comparison", () => {
  it("accepts equivalent representations of the same decimal", () => {
    expect(verifyDecimalInvariant("1.50", "1.5", "u1").passed).toBe(true);
    expect(verifyDecimalInvariant("+0.5", "0.50", "u1").passed).toBe(true);
    expect(verifyDecimalInvariant("001.200", "1.2", "u1").passed).toBe(true);
    expect(verifyDecimalInvariant("-0.00", "0", "u1").passed).toBe(true);
    expect(verifyDecimalInvariant("-0.00", "-0.0", "u1").passed).toBe(true);
    expect(verifyDecimalInvariant("0", "0.000", "u1").passed).toBe(true);
  });

  it("rejects genuinely different decimals and malformed input, with clean failures", () => {
    const diff = verifyDecimalInvariant("1.50", "1.51", "u1");
    expect(diff.passed).toBe(false);
    expect(diff.issues[0]?.kind).toBe("decimal-invariant");
    for (const [a, b] of [
      ["abc", "1.0"],
      ["1.0", "1.0.0"],
      ["", ""],
      ["1e5", "100000"],
    ] as const) {
      const result = verifyDecimalInvariant(a, b, "u1");
      expect(result.passed).toBe(false);
      expect(result.issues[0]?.message).toMatch(/could not be evaluated/);
    }
  });

  it("the deterministic verifier surfaces decimal assertions through its own issues", () => {
    const verifier = new DeterministicVerifier();
    const ok = verifier.verify({ ...baseInput, decimalAssertion: ["2.50", "2.5"] });
    expect(ok.passed).toBe(true);
    const bad = verifier.verify({ ...baseInput, decimalAssertion: ["2.50", "2.6"] });
    expect(bad.passed).toBe(false);
    expect(bad.issues.map((i) => i.kind)).toContain("decimal-invariant");
  });
});
