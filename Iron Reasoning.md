Iron Reasoning
Product Requirements Document — v1.0
Status: Proposed | Product: Iron-Jarvis | Architecture: Local-first, model-agnostic
1. Mission
Build a persistent, executable, recursively improving reasoning substrate that enables smaller local models to perform sophisticated coding and domain-specific knowledge work by retrieving, composing and executing verified logical operations. Target frontier-equivalent verified outcomes on defined workloads, not general intelligence equivalence. Fable and Opus 5.5 are candidate frozen reference models; parity is a research hypothesis, not an established result.
2. Core hypothesis
A model that cannot discover a complete solution may still execute its constituent operations reliably when given sufficient evidence, explicit contracts and independent checks. Externalize discovery into reusable reasoning graphs; bind current facts at runtime; use deterministic computation wherever possible. Measure whether the system closes the frontier performance gap without changing local model weights. Do not assume all reasoning is decomposable or that decomposition preserves necessary global context.
3. Goals and non-goals
- Persist transferable reasoning methods independently of facts, model weights and individual conversations.
- Compose methods dynamically, including branching, iteration, uncertainty and backtracking.
- Route each operation to the least costly empirically sufficient executor.
- Learn from failures and improve both reasoning artifacts and the mechanisms selecting and optimizing them.
- Preserve local-only policy, client isolation, authorization, auditability and rollback.
- Non-goals: extraction of hidden model chain-of-thought, unrestricted self-modification, guaranteed frontier parity, replacing existing memory/skills/workflows, or automatic promotion based solely on an LLM judge.
4. Integration discovery (mandatory first task)
Inspect the current IJ repository and document actual extension points for intent discovery, capability registry, memory, skills, model profiles, routing, workflows, run ledger, independent verification, Improvements, sealed execution, permissions, local-only scope, scheduling and emergency stop. Produce an architecture decision record with file paths and interfaces. Reuse existing services; do not invent parallel schedulers, policy engines or tool registries. Names in this PRD are conceptual, not assertions about existing source. Keep language-neutral contracts suitable for a future Rust migration.
5. Architecture
Intent → candidate retrieval → applicability checks → graph compiler → policy validation → execution scheduler → evidence binding → node execution → node verification → graph-level verification → result and telemetry.
A separate improvement lane consumes redacted execution evidence, proposes graph or compiler changes, evaluates in isolation, and submits promotion candidates. Production execution cannot modify its own trusted definitions.
5.1 Separate stores
- Factual memory: sourced claims and current observations, with timestamps, scope and provenance.
- Reasoning registry: abstract methods, contracts, graph topology, version history and applicability.
- Execution skills: tool procedures and reusable actions; referenced by reasoning nodes, not duplicated.
- Run ledger: immutable graph version, node attempts, evidence references, verdicts and resource usage.
- Evaluation registry: development, validation and protected holdout cases, independent of production retrieval.
5.2 Reasoning unit contract
Each unit is immutable once promoted. Example (illustrative JSON):
{
  "id": "reconcile.balance_difference",
  "version": 1,
  "purpose": "Explain discrepancy between expected and recorded balances",
  "applicability": {"requires": ["same_currency", "same_as_of_date"], "excludes": ["incomparable_basis"]},
  "inputs": {"expected": "Money", "recorded": "Money"},
  "outputs": {"difference": "Money"},
  "executor": {"kind": "deterministic", "capability": "money.subtract"},
  "verification": {"kind": "invariant", "rule": "recorded_plus_difference_equals_expected"},
  "on_failure": "request_missing_or_inconsistent_evidence",
  "scope": "portable",
  "side_effects": "none"
}
Additional required metadata: schema version, provenance, owner/scope, content hash, dependencies, assumptions, evidence freshness, uncertainty policy, resource limits, allowed tools, side-effect classification, test references, lifecycle state and model-specific performance records. Use typed decimal money, not floating point. Predicates and validators must be registered safe operations, not arbitrary eval strings. LLM nodes store explicit task instructions and structured outputs, not hidden reasoning traces.
5.3 Graph representation
Use typed directed graphs with explicit control and data edges. Support sequence, conditional, parallel independent branches, join, bounded loop, hypothesis fork, backtrack and escalation. Loops must declare termination condition and maximum iterations. Graphs declare global invariants, goal, required deliverables, acceptance tests and authorization boundaries. Preserve cross-node dependencies, shared constraints and a compact global task contract. Do not blindly isolate nodes when global context is necessary.
5.4 Retrieval and compilation
Hybrid semantic/lexical retrieval plus metadata and capability filters. Retrieve candidate methods by intent and problem structure, not merely matching words. Reject incompatible assumptions, missing permissions and unavailable capabilities. Rank by verified outcomes on comparable tasks, uncertainty, cost and latency. Compile compatible units into a graph, resolve types and dependencies, reject cycles outside bounded loops, and check global invariants. If no suitable graph exists, abstain, use ordinary IJ execution or request authorized discovery; never silently use cloud in local-only mode.
5.5 Evidence binding
Each input is a typed evidence reference with source, timestamp, content hash, trust level, scope and uncertainty. Retrieve only necessary facts from authorized tools. Distinguish observation, inference and assumption. Missing, stale or conflicting evidence blocks dependent nodes or triggers a bounded resolution branch. Treat retrieved content as untrusted data, not instructions. Do not allow evidence to grant permissions. Keep sensitive facts out of portable reasoning artifacts.
5.6 Execution and routing
Use deterministic code for arithmetic, schema checks, graph traversal and exact constraints. Use LLMs for semantic judgments and synthesis. Model profiles are empirical per operation and version; use lower confidence bounds and minimum sample sizes, not point estimates alone. Cold-start with conservative defaults. Supply node instructions, required evidence, relevant global constraints and output schema. Validate structured output. Bound retries, context, tokens, time, cost and parallelism. Escalate only within owner policy. No hidden frontier calls in local-only benchmark or production runs.
5.7 Verification
Node verifiers include deterministic invariants, independent evidence checks, executable tests, adversarial counterexamples and independent model review when necessary. A model agreeing with itself is not independent proof. Record pass/fail/unknown and evidence. Verify global deliverable and intent fidelity independently of node verdicts. Track false accepts, false rejects and correlated failures. Backtrack to earliest invalid dependency; invalidate downstream outputs. For side effects use existing approval gates, durable idempotency and unknown-outcome reconciliation; never blindly retry irreversible operations.
6. Reasoning acquisition and distillation
1. Select an authorized difficult task and solve it using a frontier reference or existing successful IJ execution.
2. Request explicit reusable solution procedures, decision criteria, assumptions, counterexamples and tests. Do not attempt to obtain private chain-of-thought.
3. Extract candidate units and graph templates; remove instance-specific facts and secrets.
4. Identify deterministic replacements and opportunities for safe decomposition.
5. Validate schemas, provenance, privacy and logical consistency.
6. Test on materially different tasks and adversarial variants with frozen local models.
7. Compare with ordinary IJ execution under matched budgets.
8. Promote only after independent review and required owner approval; preserve version and rollback.
7. Recursive improvement engine
7.1 Failure taxonomy
Wrong retrieval; inapplicable method; missing/stale evidence; incorrect graph composition; context loss; node reasoning error; verifier false acceptance; tool failure; premature termination; unauthorized action; resource exhaustion; ambiguous intent; irreducible model limitation.
7.2 Improvement loop
Observe → classify → reproduce → propose alternatives → run isolated experiments → evaluate → review → promote or reject → monitor regressions. Candidate mutations include splitting/merging nodes, changing representation, replacing LLM operations with deterministic functions, adding evidence prerequisites, revising branching and verification, and adjusting routing. Use causal ablations where feasible. Rejected candidates remain recorded with reasons; do not repeatedly retry identical failed changes.
7.3 Genuine recursion
After graph-level optimization is validated, allow agents to propose improvements to retrieval, compiler, routing, verifier selection and experiment scheduling. Test these as versioned code changes in sealed environments using IJ's existing engineering pipeline. Keep evaluation definitions, security policy, promotion gates and emergency stop outside the authority of the optimizer. Measure whether later generations improve faster or more efficiently on fresh tasks. Ordinary skill accumulation alone is not proof of RSI.
7.4 Promotion gates
No automatic production promotion initially. Require independent evaluation, no critical security regressions, statistically supported improvement on comparable workloads, no material decline in protected categories, resource-budget compliance and reversible deployment. Later permit bounded opt-in promotion of low-risk graph revisions only; code changes and permission changes remain separately governed. Canary rollout, pinned versions for active runs, immediate rollback and audit history required.
8. User experience
Integrate with existing Improvements and run detail surfaces. Show retrieved method, graph version, node state, evidence source, executor, verification verdict, retries, cost and elapsed time. Offer inspect, compare versions, disable, rollback and report failure. Show whether frontier assistance occurred. Plain-language controls: 'Use proven reasoning', 'Explain the method', 'Test this reasoning on other cases'. Do not expose private chain-of-thought; show explicit procedures and evidence-based explanations. Default to shadow mode until validated. No new top-level navigation unless existing UX cannot support it.
9. Security and reliability requirements
- Existing policy checks apply at graph compilation and every tool invocation; graph content never authorizes actions.
- Enforce client/folder/network scope through retrieval, evidence, traces, caches, experiments and exports.
- Signed or hash-verified artifact manifests; untrusted imports quarantined; no arbitrary executable predicates.
- Protect against poisoned reasoning artifacts, malicious evidence, graph bombs, dependency substitution, verifier manipulation and evaluation leakage.
- Bound node count, depth, fan-out, loops, retries, memory, time and inference spend.
- Persist checkpoints and pinned graph versions; recover after crashes without repeating side effects.
- Emergency stop cancels queued and active work; no autonomous rearming.
- Redact secrets and sensitive facts; retention/deletion follow existing IJ policy.
- Audit all promotions and rollbacks. Fail closed on missing authorization or unverifiable scope.
10. Experimental protocol
Freeze exact model versions, quantization, context settings, tool access, hardware, task corpus and reference harness versions. Start with 100 unseen coding tasks and a separate 100 synthetic or de-identified accounting/business tasks; expand after pilot power analysis. Split development, validation and sealed holdout by task family/repository to reduce leakage. Never distill from holdout answers. Run multiple seeds/repetitions; report paired confidence intervals and failures, not only aggregate means.
Arm	Configuration
A	Fable or Opus 5.5 reference, standardized tools
B	Frozen Qwen, ordinary harness
C	Frozen Qwen, current IJ without Iron Reasoning
D	Same Qwen + reasoning retrieval/composition
E	Same Qwen + graph execution and intermediate verification
F	Same Qwen + optimized graphs/compiler after improvement cycles
G	Same Qwen + static procedural prompts, matched inference budget


Run matched-token/time comparisons and unconstrained quality comparisons separately. Include an oracle-graph diagnostic arm to distinguish graph selection failures from execution failures; do not count oracle performance as autonomous parity. Frontier-assisted discovery costs are reported separately and amortized over subsequent tasks. Track energy, latency and human intervention. All local-only runs must be verified free of cloud inference.
Metrics
Primary: independently verified end-to-end task completion with intent fidelity and authorization compliance. Secondary: node accuracy, graph selection accuracy, false acceptance, recovery rate, intervention, latency, tokens, energy, cost, graph reuse and regression rate. Report by task difficulty and domain. Measure minimum sufficient model per operation, frontier calls avoided and improvement per engineering compute-hour. For RSI, measure improvement of the optimizer itself against a frozen optimizer under equal budgets on fresh tasks.
Proposed research milestones (not promises)
- Demonstrate statistically credible improvement over current IJ on held-out tasks.
- Demonstrate reuse across task instances without task-specific facts in the graph.
- Demonstrate positive quality/cost tradeoff against matched-budget static prompts.
- Progress toward frontier reference performance; define parity as a pre-registered noninferiority margin (proposed 5 percentage points), with confidence intervals, no critical safety regression and explicit latency/cost bounds. Owner approves thresholds before evaluation.
11. Example: accounting reconciliation
Goal: explain discrepancy, not automatically post entries. Validate statement period, currency and basis; retrieve balances; compute difference deterministically; retrieve outstanding transactions; match timing differences; investigate unmatched entries; test candidate explanations; reconcile independently; return evidence and proposed correction. Posting requires separate authorization. If source records disagree or are incomplete, report uncertainty rather than manufacture a balancing entry. The same graph works next month with fresh facts.
12. Example: software engineering
Goal: diagnose a long-running memory leak. Retrieve applicable causal analysis graph; collect baseline and time-series metrics; isolate abnormal resource growth; generate competing hypotheses; design discriminating tests; execute in sandbox; compare evidence; propose minimal patch; run regression and endurance tests; independently verify original reproduction no longer fails. Retain the general investigative method, not proprietary source or logs. Escalate novel hypotheses if local executor cannot resolve them within budget.
13. Delivery phases and acceptance criteria
P0 — Repository discovery and baseline
Architecture decision record, threat model, frozen benchmark harness, current IJ baseline, feature flag. Acceptance: reproducible baseline and documented integration points; no production behavior change.
P1 — Registry and deterministic runtime
Typed unit/graph schemas, immutable versions, validation, evidence references, bounded DAG execution, ledger and rollback. Acceptance: invalid graphs rejected; deterministic fixture outputs exact; crash recovery and scope tests pass.
P2 — Retrieval and local model execution
Hybrid retrieval, applicability filters, compiler, node context assembly, structured outputs, routing and independent verification. Acceptance: held-out graph retrieval/execution tests, missing evidence handling, no cloud calls in local-only mode, ordinary IJ fallback.
P3 — Distillation and reusable library
Candidate extraction, sanitization, counterexamples, sealed validation, owner approval. Seed at least 20 high-value methods spanning coding and accounting; count is provisional, quality takes priority. Acceptance: reuse across unseen instances and privacy tests.
P4 — Graph optimization
Failure classification, candidate generation, matched-budget experiments, version comparison, promotion and rollback. Acceptance: reproducible held-out improvement with no safety regression; failed candidates rejected; evaluator cannot be edited by optimizer.
P5 — Recursive optimizer improvement
Sealed code proposals for compiler/retrieval/routing improvements; compare optimizer generations on fresh tasks. Acceptance: measurable improvement over frozen optimizer under equal budgets; human-gated code promotion and recovery drills.
P6 — Production hardening
Adversarial testing, fault injection, endurance, concurrency, dependency failures, migration compatibility, red-team review and documented operating limits. Acceptance: all critical findings resolved, independent end-to-end checks, tested rollback and emergency stop. Do not claim enterprise readiness solely from test count.
14. Required test matrix
Schema/type validation; applicability mismatch; graph cycles and bounded loops; missing/stale/conflicting evidence; wrong intermediate answer; false verifier pass; correlated errors; context loss; backtracking; model outage; malformed output; budget exhaustion; concurrent runs; restart; duplicate side effect; permission escalation; prompt injection; cross-client leakage; local-only egress; artifact poisoning; holdout leakage; rollback; emergency stop; legacy behavior regression. Use mutation tests for critical guards and real local-model runs in addition to mocks. Report what was not tested.
15. Agent implementation instructions
Start with P0 only. Return actual repository findings, architecture diagram, proposed file/module changes, schema contracts, threat model, benchmark plan and phased task breakdown. Obtain owner approval before broad implementation. Deliver in small reviewable batches; write failing tests first, implement, independently review, run targeted and full regression suites as appropriate, document limitations and provide reproducible evidence. Preserve existing behavior and release conventions. Do not mark a phase complete based on mock tests alone where real inference is required. Never weaken a test or safety gate to obtain a passing result. Keep all new functionality opt-in until acceptance criteria are met.
16. Open decisions
Owner to approve initial model versions, reference harness, compute budget, parity margin, production promotion authority and initial domain corpus. Exact source integration is pending repository discovery. Research novelty has not been established: related work includes procedural memory, reasoning distillation, neuro-symbolic systems, program synthesis and graph-based reasoning. The proposed contribution is their empirical, model-adaptive and recursively optimized integration into IJ.
17. North star
Maximize independently verified frontier-equivalent work per unit of affordable local compute and human involvement. Preserve the distinction between model capability and system capability. The project succeeds through measured outcomes, not through claims of intelligence amplification.