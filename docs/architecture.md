# Architecture

Iron Reasoning is a local-first reasoning substrate. Graphs of typed reasoning units are compiled, validated against policy and a semantic artifact validator, and executed in-memory against bound evidence by a scheduler that runs in this scaffold. The append-only ledger is currently a separate generic primitive; runtime event integration is planned. Nothing in the scaffold makes a network request. The pipeline below is the designed flow; the section "Enforced today versus planned" states exactly which stages run.

## Pipeline

```mermaid
flowchart LR
    A[Intent] --> B[Retrieval: candidates by intent and structure]
    B --> C[Applicability and permission filters]
    C --> D[Graph compiler]
    D --> E[Policy validation]
    E --> F[Scheduler: bounded resources]
    F --> G[Evidence binding: data only, never instructions]
    G --> H[Node execution: capabilities or local model]
    H --> I[Node verification]
    I --> J[Graph-level verification]
    J --> K[Result, ledger record, telemetry]
    I -- backtrack on invalid node --> F
```

## Layers and their files

1. `src/domain/` — typed contracts. The PERSISTED shapes live in `persisted.ts` and are defined by `schemas/*.schema.json`, which are authoritative. The RUNTIME shapes (`reasoning-unit.ts`, `graph.ts`, `evidence.ts`) are deliberately distinct from the persisted shapes; `persist-adapter.ts` provides the narrow honest conversions, including `persistedGraphToCompileInput`, which lowers a persisted graph onto the current compiler as far as the shapes are representable. Capabilities are explicit, versioned, immutable snapshots held in a registry that is sealed once the runtime starts: `CapabilityRegistry.register` accepts any validated name (non-empty string, strict semantic version, descriptor-safe value), so the allowed set is deployment and registration controlled rather than hard-coded, and a name that was never registered fails authorization. `limits.ts` fixes global bounds; `validateLimitsWithinBounds` rejects graphs that exceed them.
2. `schemas/` — JSON Schema (draft 2020-12) for reasoning units, graphs, evidence references, ledger records and evaluation cases. The loader lives in `src/schema/loader.ts` (`schemas/index.ts` is a compatibility shim) and compiles into the shipped package. `npm run schema:validate` checks every schema file itself.
3. `src/compiler/` — resolves dependencies, types and cycles, and rejects graphs outside bounds. `src/routing/` — profile-based executor selection: the router deterministically picks the first permitted endpoint (the preferred endpoint if allowed, else the first local endpoint, else the first permitted remote endpoint). It is a first-eligible route, not a least-cost or empirical ranking; there is no cost model in this scaffold. `src/runtime/` — scheduler, checkpoints, capability dispatch; the scheduler's `graphPermissions` option makes the graph's closed-vocabulary permission set actually control model execution (a `local-model:inference` op requires the graph to declare `network-local-model`, else the run fails closed). `src/verify/` — deterministic checks and named global verifiers. `src/ledger/` — append-only run records shaped by `schemas/ledger-record.schema.json`. `src/policy/` — authorization gates. `src/registry/`, `src/retrieval/`, `src/distill/`, `src/optimizer/`, `src/eval/` — registry, retrieval, distillation, improvement and evaluation modules. `src/artifacts/` — semantic artifact validator (`validateArtifacts`) and content-hash helpers; it validates unit ids and exact versions, edge endpoints and ports, port type equality, required input coverage (edge, static binding, evidence binding, or element feed into a loop body's sole object input; there is no scheduler-derived exemption — an input-free loop exit condition is the honest compile-only model), capability and permission consistency, `sha256:` content hashes, shipped-fixture evidence hashes (a bundle loaded from disk re-hashes each fixture file an evidence `source` names and fails on drift), loop semantics, and current-compiler compatibility where representable (`npm run artifacts:validate`). Permission reconciliation (`src/domain/permissions.ts`, closed tool-to-permission vocabulary) is enforced by the semantic validator's `PERMISSION` pass: every unit `allowedTools` entry must map to a graph-declared permission, unsupported tool names and remote-model declarations fail closed, and a model-call unit must declare a model-execution tool.
4. `graphs/library/` — versioned example artifacts. Each folder holds one graph JSON plus the reasoning-unit JSON files its nodes reference. Current examples: `accounting-reconciliation` (10 units) and `memory-leak-diagnosis` (11 units).
5. `docs/` — this document, decision records, threat model, benchmark plan, roadmap and operating limits.

## Example artifact shape

Each `graphs/library/<name>/` folder is self-contained. The graph JSON lists nodes (`nodeId`, `unitId`, `unitVersion`) and edges (`from`, `to`, optional ports, kind of `data`, `evidence` or `control`), declares resource `limits`, closed-set `permissions`, a `verification` contract and `lifecycle` state. Nodes may carry `staticBindings` (literal inputs) and `evidenceBindings` (ports covered by graph-level `evidence` entries). Bounded loops carry `isBoundedLoop: true` and a `maxIterations` cap on the node; the loop body and exit condition are ordinary units wired by data and control edges, and the exit node exposes a boolean `continue` output. Because persisted units declare no body, the loop body is derived from the body-feed rules (unnamed data feeds and array-to-object element feeds out of the loop node). Loop execution is not implemented: the shipped loop examples are compile-only, their exit conditions declare no scalar inputs (nothing in the graph produces iteration state, and the declared `maxIterations` cap is the structural bound), and the validator's coverage rules grant no scheduler-derived exemption. Evidence references, standalone (graph `evidence`) and embedded (eval-case `input.evidence`), carry a `contentHash` under the runtime contract: exactly `sha256:` plus 64 lowercase hex digits; md5-style, shortened and mixed-case values are rejected by schema and semantic validation. Standalone evidence may reference a fixture file shipped under the bundle directory (`fixtures/`): the `contentHash` is then the sha256 of those file bytes, and a bundle loaded from disk is re-hashed against the file by `validateArtifacts` and by `tests/fixture-hashes.test.ts`, so editing a fixture or its reference without restamping fails the check. Every graph and unit file carries a `contentHash`, sha256 of its canonical JSON with the hash field removed; restamp after edits with `npm run artifacts:restamp-hashes`, and verify without writing with `npm run artifacts:check` (`node scripts/restamp-artifact-hashes.mjs --check`), which runs inside `npm run check` and fails on stale tracked hashes. The artifact test suite strict-validates the tracked bundles as loaded from disk; a separate in-memory restamp idempotency test never mutates tracked files.

## Persisted versus runtime shapes

The persisted shapes in `src/domain/persisted.ts` are the schema shapes and are what lives on disk. The runtime shapes (`ReasoningUnit`, `ReasoningGraph`, `EvidenceReference`, `LedgerRecord`) answer different questions and do not interconvert wholesale: persisted units describe an executable component class with typed ports, runtime units carry epistemic content. `persistedEvidenceToRuntime`, `persistedLedgerRecordToRuntime`, `persistedEvalCheckToMetric` and `persistedGraphToCompileInput` are the only supported conversions, and they refuse rather than invent when a value has no honest equivalent.

## Enforced today versus planned

Enforced in code today: schema validation; semantic artifact validation; deterministic compilation (references, types, limits, loops, cycles, fail-closed); in-memory scheduling with budgets and a stop token; the generic in-memory hash-chained ledger primitive (append-only records of `runId`, `type`, `payload` with a sha256 chain and hydrate verification); deterministic money capabilities and the compute-difference eval fixture; local-only egress refusal; fail-closed policy and flags.

Planned, not present (P1-P6 in docs/roadmap.md): model-call execution and real model validation; full loop runtime; live evidence retrieval and binding; durable recovery, idempotent side effects and active cancellation of durable work; live Iron Jarvis integration; production security posture. Complete LLM graphs are not executable in this scaffold.

## Invariants

1. Graph content never authorizes actions. Existing policy checks apply at compilation and at every capability call.
2. Evidence is data only. Retrieved content is carried verbatim, marked untrusted and never interpreted as instructions. Evidence cannot grant permissions.
3. Deterministic work goes to capabilities; models handle semantic judgment only. Money uses typed decimals, never floats.
4. Only bounded loops iterate, and every loop has a declared maximum and exit condition. Loop execution is not implemented: a persisted graph wires no scheduler-derived inputs, the shipped exit conditions declare no scalar ports, and the declared `maxIterations` cap is the structural bound on iteration.
5. Verification is independent of generation. A model agreeing with itself is not proof.
6. Production execution cannot modify its own trusted definitions; promotion is a separate, reviewed lane.
7. The run ledger is append-only and hash-chained. Today it is a generic primitive: `Ledger.append` stores any validated `runId`/`type`/`payload` triple. Recording graph version, attempts, evidence references, verdicts and resource usage as ledger records is the planned runtime event integration (P1-P6 in docs/roadmap.md); the runtime does not yet emit those records, so no consumer should read them from the ledger today.

## What is interface only

Model-facing surfaces are interfaces. Nothing here claims working model validation; routing decisions, prompt templates and structured-output validation are contract shapes awaiting real executors. The capability set a runtime may invoke is whatever the deployment registered before `seal()`; there is no hard-coded capability name list, only the registration contract in `src/runtime/capabilities.ts`.
