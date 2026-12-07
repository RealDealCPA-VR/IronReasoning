# Benchmark plan

Purpose: measure whether bound evidence, explicit contracts and independent verification close the gap between a small local model and frontier reference performance on defined workloads. This is a research hypothesis to test, not a result to claim.

## Freezing

Before any run: exact model versions and quantization, context settings, tool access, hardware, task corpus and reference harness versions. Record all of it. Frozen artifacts are the only comparable ones.

## Arms

1. A: frontier reference (Fable or Opus 5.5) with standardized tools.
2. B: frozen local model, ordinary harness.
3. C: same local model, current IJ without Iron Reasoning.
4. D: same model plus reasoning retrieval and composition.
5. E: same model plus graph execution and intermediate verification.
6. F: same model plus optimized graphs and compiler after improvement cycles.
7. G: same model plus static procedural prompts at matched inference budget.
8. Oracle-graph diagnostic arm: gold graph provided, to separate graph selection failures from execution failures. Oracle results never count as autonomous parity.

## Corpus

Start with 100 unseen coding tasks and 100 synthetic or de-identified accounting or business tasks. Split development, validation and sealed holdout by task family and repository. Expand only after a pilot power analysis. Never distill from holdout answers.

## Protocol

Multiple seeds per task. Matched-token and matched-time comparisons reported separately from unconstrained quality comparisons. Paired confidence intervals, not aggregate means. Report failures and near-misses, not only successes. All local-only runs verified free of cloud inference before results count. Frontier-assisted discovery costs reported separately and amortized over subsequent tasks.

## Metrics

Primary: independently verified end-to-end task completion with intent fidelity and authorization compliance. Secondary: node accuracy, graph selection accuracy, false acceptance rate, recovery rate, human interventions, latency, tokens, energy, cost, graph reuse, regression rate. Report by task difficulty and domain. Track minimum sufficient model per operation, frontier calls avoided and improvement per engineering compute-hour. For recursive improvement, compare optimizer generations against a frozen optimizer at equal budgets on fresh tasks.

## Parity criterion

Pre-registered noninferiority margin of 5 percentage points against the frontier reference, with confidence intervals, no critical safety regression and explicit latency and cost bounds. The owner approves thresholds before evaluation begins. No promotion on LLM-judge opinion alone.

## Reporting

Every result names its arm, seed count, budget match and verification method. What was not tested is reported alongside what was.
