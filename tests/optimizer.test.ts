import { describe, expect, it } from "vitest";
import {
  Optimizer,
  ProtectedStore,
  defaultOptimizerPolicy,
  type ExperimentResult,
  type Proposal,
} from "../src/optimizer/index.js";

const definition = { id: "eval-1", name: "recon accuracy", weight: 2 };

function makeOptimizer(): Optimizer {
  const store = new ProtectedStore<Record<string, unknown> & { id: string }>();
  store.register(definition);
  const evaluator = {
    name: "static-evaluator",
    version: "1.0.0",
    score({ proposal }: { proposal: Proposal; definition: Readonly<Record<string, unknown>> }) {
      const change = proposal.change as { bump?: number };
      return 1 + (change.bump ?? 0) / 10;
    },
  };
  return new Optimizer(store, evaluator, defaultOptimizerPolicy);
}

describe("optimizer", () => {
  it("hands out frozen protected evaluation definitions that cannot be mutated", () => {
    const store = new ProtectedStore<{ id: string } & Record<string, unknown>>();
    store.register(definition);
    const def = store.get("eval-1");
    expect(Object.isFrozen(def)).toBe(true);
    expect(() => {
      (def as unknown as { weight: number }).weight = 99;
    }).toThrow();
    expect(() => store.register(definition)).toThrow(/already registered/);
  });

  it("deep-clones and deep-freezes nested definitions; caller mutation is isolated", () => {
    const store = new ProtectedStore<{ id: string } & Record<string, unknown>>();
    const mutable = { id: "eval-nested", thresholds: { hard: 10 } };
    store.register(mutable);
    mutable.thresholds.hard = 999; // must not affect the stored definition
    const def = store.get("eval-nested") as unknown as { thresholds: { hard: number } };
    expect(def.thresholds.hard).toBe(10);
    expect(Object.isFrozen(def.thresholds)).toBe(true);
    expect(() => {
      (def.thresholds as { hard: number }).hard = 999;
    }).toThrow();
  });

  it("refuses proposals that reference unknown evaluations", () => {
    const opt = makeOptimizer();
    const proposal: Proposal = {
      id: "p1",
      summary: "tweak",
      change: {},
      evaluationIds: ["missing-eval"],
    };
    expect(() => opt.submit(proposal)).toThrow(/unknown or unprotected evaluation/);
  });

  it("refuses duplicate proposal ids and duplicate required evaluation ids", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: {}, evaluationIds: ["eval-1"] });
    expect(() =>
      opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] }),
    ).toThrow(/duplicate proposal ids/);
    expect(() =>
      opt.submit({ id: "p2", summary: "s", change: {}, evaluationIds: ["eval-1", "eval-1"] }),
    ).toThrow(/duplicate required evaluation ids/);
  });

  it("keeps a deep-frozen snapshot of submitted proposals; caller mutation cannot reach it", () => {
    const opt = makeOptimizer();
    const proposal: Proposal = {
      id: "p-frozen",
      summary: "s",
      change: { bump: 2 },
      evaluationIds: ["eval-1"],
    };
    opt.submit(proposal);
    (proposal.change as { bump: number }).bump = 999;
    const results = opt.runExperiment("p-frozen");
    // The stored snapshot still sees bump: 2 -> score 1.2, not 999.
    expect(results[0]!.score).toBe(1.2);
  });

  it("experiments read the frozen definition; scores come from it, never mutate it", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const results = opt.runExperiment("p1");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      proposalId: "p1",
      evaluationId: "eval-1",
      score: 1.2,
      baselineScore: 1,
      evaluatorId: "static-evaluator",
      evaluatorVersion: "1.0.0",
    });
    expect(results[0]!.experimentId).toMatch(/^exp-[0-9a-f]{16}$/);
    expect(
      (
        opt as unknown as { protectedEvaluations: ProtectedStore<{ id: string }> }
      ).protectedEvaluations.get("eval-1"),
    ).toEqual(definition);
  });

  it("refuses non-finite scores instead of recording them", () => {
    const store = new ProtectedStore<Record<string, unknown> & { id: string }>();
    store.register({ id: "eval-1" });
    const opt = new Optimizer(
      store,
      {
        name: "nan-evaluator",
        version: "1.0.0",
        score: () => Number.NaN,
      },
      defaultOptimizerPolicy,
    );
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    expect(() => opt.runExperiment("p1")).toThrow(/non-finite score/);
  });

  it("records results under a deterministic experiment id bound to proposal and evaluator", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    opt.submit({ id: "p2", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const first = opt.runExperiment("p1");
    const second = opt.runExperiment("p1");
    // Same proposal, evaluator and evaluations: deterministic id, stable runs.
    expect(second[0]!.experimentId).toBe(first[0]!.experimentId);
    // A different proposal is bound to a different experiment id.
    const other = opt.runExperiment("p2");
    expect(other[0]!.experimentId).not.toBe(first[0]!.experimentId);
    // Each result carries its experiment id.
    expect(first[0]!.proposalId).toBe("p1");
  });

  it("refuses promotion against results that were never recorded internally", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const forged: ExperimentResult[] = [
      {
        experimentId: "exp-forged0000000000",
        proposalId: "p1",
        evaluationId: "eval-1",
        score: 99,
        baselineScore: 1,
        evaluatorId: "static-evaluator",
        evaluatorVersion: "1.0.0",
      },
    ];
    const decision = opt.promote("p1", forged, { approvedBy: "owner" });
    expect(decision.outcome).toBe("rejected");
    expect((decision as { reason: string }).reason).toMatch(/internally recorded/);
  });

  it("refuses promotion when a supplied result was tampered after the experiment ran", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const results = [...opt.runExperiment("p1")];
    const tampered = [{ ...results[0]!, score: 99 }];
    const decision = opt.promote("p1", tampered, { approvedBy: "owner" });
    expect(decision.outcome).toBe("rejected");
    expect((decision as { reason: string }).reason).toMatch(
      /does not match the internally recorded/,
    );
  });

  it("refuses promotion when no experiment has been run for the proposal", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    // A non-empty supplied list is required to reach the recorded-results
    // check; an empty list is refused earlier for supplying no results.
    const supplied: ExperimentResult[] = [
      {
        experimentId: "exp-notrecorded00000",
        proposalId: "p1",
        evaluationId: "eval-1",
        score: 1.2,
        baselineScore: 1,
        evaluatorId: "static-evaluator",
        evaluatorVersion: "1.0.0",
      },
    ];
    const decision = opt.promote("p1", supplied, { approvedBy: "owner" });
    expect(decision.outcome).toBe("rejected");
    expect((decision as { reason: string }).reason).toMatch(
      /No internally recorded experiment results for proposal 'p1'/,
    );
  });

  it("builds the promotion candidate from internally recorded results", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const decision = opt.promote("p1", opt.runExperiment("p1"), { approvedBy: "owner" });
    expect(decision.outcome).toBe("promoted");
    if (decision.outcome === "promoted") {
      expect(Object.isFrozen(decision.candidate.results[0])).toBe(true);
      expect(decision.candidate.results[0]!.score).toBe(1.2);
    }
  });

  it("promotes only when every evaluation improves beyond the threshold", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "good", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const decision = opt.promote("good", opt.runExperiment("good"), { approvedBy: "owner" });
    expect(decision.outcome).toBe("promoted");
    if (decision.outcome === "promoted") {
      expect(decision.candidate.approvedBy).toBe("owner");
      expect(Object.isFrozen(decision.candidate)).toBe(true);
      expect(Object.isFrozen(decision.candidate.proposal)).toBe(true);
      expect(() => {
        (decision.candidate as { proposalId: string }).proposalId = "tampered";
      }).toThrow();
    }

    opt.submit({ id: "weak", summary: "s", change: { bump: 0.1 }, evaluationIds: ["eval-1"] });
    expect(opt.promote("weak", opt.runExperiment("weak"), { approvedBy: "owner" }).outcome).toBe(
      "rejected",
    );

    opt.submit({ id: "flat", summary: "s", change: {}, evaluationIds: ["eval-1"] });
    expect(opt.promote("flat", opt.runExperiment("flat"), { approvedBy: "owner" }).outcome).toBe(
      "rejected",
    );
  });

  it("rejects promotion without explicit owner approval", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const results = opt.runExperiment("p1");
    expect(opt.promote("p1", results, { approvedBy: "" }).outcome).toBe("rejected");
    expect((opt.promote("p1", results, { approvedBy: "" }) as { reason: string }).reason).toMatch(
      /owner approval/,
    );
  });

  it("rejects result sets that are mismatched or incomplete", () => {
    const opt = makeOptimizer();
    opt.submit({ id: "p1", summary: "s", change: { bump: 2 }, evaluationIds: ["eval-1"] });
    const results = opt.runExperiment("p1");

    const wrongProposal = [{ ...results[0]!, proposalId: "p2" }];
    expect(opt.promote("p1", wrongProposal, { approvedBy: "owner" }).outcome).toBe("rejected");

    const wrongEvaluator = [{ ...results[0]!, evaluatorId: "other" }];
    expect(opt.promote("p1", wrongEvaluator, { approvedBy: "owner" }).outcome).toBe("rejected");

    const nonFinite = [{ ...results[0]!, score: Number.POSITIVE_INFINITY }];
    expect(opt.promote("p1", nonFinite, { approvedBy: "owner" }).outcome).toBe("rejected");

    expect(opt.promote("p1", [], { approvedBy: "owner" }).outcome).toBe("rejected");
  });

  it("requires every required evaluation to meet the minimum relative improvement", () => {
    const store = new ProtectedStore<Record<string, unknown> & { id: string }>();
    store.register({ id: "eval-1" });
    store.register({ id: "eval-2" });
    const opt = new Optimizer(
      store,
      {
        name: "mixed-evaluator",
        version: "1.0.0",
        score({ proposal, definition }) {
          const change = proposal.change as { bump?: number };
          const bump = change.bump ?? 0;
          // eval-1 improves strongly (0.20), eval-2 weakly (0.01).
          return definition["id"] === "eval-1" ? 1 + bump / 10 : 1 + bump / 100;
        },
      },
      defaultOptimizerPolicy,
    );
    opt.submit({
      id: "p1",
      summary: "s",
      change: { bump: 2 },
      evaluationIds: ["eval-1", "eval-2"],
    });
    const decision = opt.promote("p1", opt.runExperiment("p1"), { approvedBy: "owner" });
    expect(decision.outcome).toBe("rejected");
    expect((decision as unknown as { reason: string }).reason).toMatch(
      /eval-2.*below the required/,
    );
  });
});
