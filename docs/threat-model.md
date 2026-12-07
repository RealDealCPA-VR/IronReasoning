# Threat model

Scope: the Iron Reasoning substrate and its artifacts. Assets: client data, the reasoning registry, the run ledger, evaluation holdouts and the local model. Assumption: the operator's machine is the trust boundary; local-only rejects remote endpoints, while remote eligibility requires an `allow-remote` profile and the `cloudModelEgress` flag.

Control status legend. **Enforced** means a test exercises the control in this repository today. **Planned** means the control is designed but not present; it is claimed by a phase in docs/roadmap.md and must not be relied on. Where a control is listed without a marker, it is enforced to the extent the scaffold can enforce it (in-memory, no live system behind it).

## Adversaries and threats

1. Poisoned reasoning artifacts. A malicious or corrupted graph or unit carries instructions or predicates that change behavior when retrieved. Controls: schema validation (enforced), semantic artifact validation including port, coverage, capability, loop and hash checks (enforced), `sha256:` content hashes (format enforced; hash-equals-content verification available and applied via `verifyArtifactContentHash`), lifecycle gates (schema field only; enforcement is planned, P1), review before promotion (process), quarantine of untrusted imports (planned, P1), no arbitrary executable predicates (enforced by schema), mutation tests on guards (planned, P6).
2. Malicious evidence. Retrieved content tries to act as instructions. Controls: evidence is data only, carried verbatim, marked untrusted, never interpreted as prompts (contract enforced by tests on the runtime surfaces); evidence cannot grant permissions (enforced); live retrieval and its injection matrix (planned, P2/P6).
3. Graph bombs. A graph with runaway loops, deep fan-out or huge context exhausts resources. Controls: global bounds in `src/domain/limits.ts`, per-node limits, closed loop caps (enforced at compilation and semantic validation), budget ledger records (partially enforced, in-memory), scheduler refusal above bounds (enforced in-memory). Endurance and concurrency behavior is planned, P6.
4. Dependency substitution. A run swaps a pinned unit or evidence for a different version. Controls: content hashes (enforced, format and optional equality), version agreement checks between graphs and units (enforced in the semantic validator), pinned graph versions for active runs and hash-verified manifests (planned, P1).
5. Verifier manipulation. A node influences its own verifier, or a model grades itself. Controls: independent verification, registered deterministic checks only, graph-level verification separate from node verdicts (enforced as contracts and tests). Real model grading does not exist here; tracking of false accepts and correlated failures is planned, P2/P6.
6. Evaluation leakage. Holdout cases reach training, distillation or retrieval. Controls: sealed holdouts separate from production retrieval, no distillation from holdout answers, split by task family and repository (planned, P3; the optimizer's protected store enforces frozen evaluation definitions in-memory today).
7. Cross-client leakage. One client's facts enter another's run through caches, traces, exports or retrieved graphs. Controls: scope enforcement across retrieval, evidence, caches, experiments and exports (planned, P2-P5); graphs carry no instance-specific facts (checked by review; no live system to leak today).
8. Unauthorized action. Graph content claims permissions or a side effect runs without approval. Controls: fail closed on missing authorization, capabilities are explicit versioned snapshots in a registry sealed before runs, and an unregistered name fails authorization (enforced); the allowed set is deployment and registration controlled, not a hard-coded name list. Capability and permission consistency of artifacts (enforced in the semantic validator), posting and other side effects behind separate approval gates (contract; no side effect can run today), idempotency and unknown-outcome reconciliation for side effects (planned, P6).
9. Prompt injection through retrieval. Controls: same as 2, plus adversarial variants in every evaluation arm.
10. Ledger tampering. Controls: append-only design, hash-chained records, no delete path (enforced in-memory as a generic `runId`/`type`/`payload` primitive; runtime event records for graph versions, attempts, evidence, verdicts and resources are planned, and durable persistence is an interface with recovery from partial writes planned, P1).
11. Supply chain. Controls: pinned dependencies, no arbitrary code execution from artifact content (enforced; artifact content is data and is never executed), dependency substitution tests (planned, P6).
12. Emergency stop bypass. Controls: the in-process stop token halts the scheduler loop and cannot rearm itself (enforced in-memory). There is no durable work to cancel in this scaffold; cancellation of durable jobs is planned with P1 recovery work.

## Out of scope

Physical access to the operator's machine, a compromised OS, or a malicious local model runtime. These are platform threats, not substrate threats; note them and escalate to the operator.

## Review cadence

Revisit at each phase gate in `docs/roadmap.md` and after any new capability name, permission or evidence kind. Every critical finding must close before the phase is claimed done. A passing test count is not evidence of safety.
