# Iron Reasoning

Local-first, model-agnostic reasoning substrate. Reasoning graphs are compiled from typed units. The append-only ledger is a standalone primitive; wiring scheduler and runtime events into it is planned work. Everything is designed to run on-device by default; no request leaves the machine unless routing is explicitly configured for it: an `allow-remote` profile plus the `cloudModelEgress` feature flag. There is no separate capability egress grant.

This repository is a scaffold. Contracts, schemas, validation and safe skeletal implementations exist today; full execution does not. See "What is enforced today" below, and treat everything else as planned work (P1-P6 in docs/roadmap.md).

## What is enforced today

1. Schema-definition validation: `npm run schema:validate` validates the JSON Schema definitions themselves (reasoning units, graphs, evidence references, ledger records and eval cases) against AJV. This checks the schemas, not artifact instances.
2. Artifact-instance validation: semantic checks on each graph bundle's instances — unit and version resolution, edge endpoint and port checks, port type equality, required input coverage, capability and permission consistency, loop semantics, content-hash format, and compilation through the current compiler where the shapes are representable. Bundles loaded from disk also re-hash each fixture file a graph evidence entry references and fail on drift between the file bytes and the declared hash. This validates actual artifact contents, not just their JSON shape (`npm run artifacts:validate`).
3. Deterministic compilation: structure, references, types, limits, bounded loops and cycles are checked fail-closed.
4. In-memory append-only ledger with a hash chain; local-only egress refusal in the routing module; fail-closed policy and feature flags.
5. Deterministic money capabilities (typed decimals) and the matching eval fixture in `graphs/library/`.

## What is planned, not present

1. Model-call execution and real model validation. No model is wired in.
2. Full loop runtime: bounded loops are validated and compiled, not executed end to end.
3. Live evidence retrieval and binding from real sources.
4. Durable recovery, idempotent side effects, and active cancellation of durable work.
5. Live Iron Jarvis integration (ADR 0001 is open).
6. Production security posture. Complete LLM graphs are not executable in this scaffold; only the deterministic money subset executes, as a fixture.

This repository is a scaffold: it provides the package layout, schemas, typed contracts and safe skeletal implementations described in `Iron Reasoning.md`. It is a standalone Node 22 + TypeScript ESM library because the original Iron Jarvis source repository is not present in this folder, so no code is imported from it. Nothing here claims working model validation; model-facing surfaces are interfaces.

## Layout

1. `src/` — typed domain types, schema loader, registry, compiler, runtime, capabilities, verifier, ledger, retrieval, routing, distillation, optimizer, evaluation and policy modules.
2. `schemas/` — AJV-compatible JSON Schemas for reasoning units, graphs, evidence references, run ledger records and evaluation cases. A combined `schemas/schema.json` plus the individual schemas ship in the package and are importable through the `iron-reasoning/schemas/schema.json` and `iron-reasoning/schemas/*.schema.json` export subpaths; library graph artifacts are importable through `iron-reasoning/graphs/*`. These exports expose data files for validation and inspection; they add no execution.
3. `graphs/library/` — example artifacts: an accounting reconciliation and a memory-leak diagnosis, each with non-sensitive fixture files whose hashes are byte-verified by the test suite.
4. `docs/` — architecture overview, ADRs, threat model, benchmark plan, roadmap and operating limits.
5. `tests/` — Vitest suites covering scaffold behavior.

## Requirements

Node 22 (see `.nvmrc`). No other system dependencies, except that `npm run smoke:pack` requires the `tar` command on PATH, which the script uses to list tarball contents.

## Commands

```sh
npm install
npm run check       # typecheck, lint, format:check, schema:validate, artifacts:check, artifacts:validate, test, package:check (build + npm pack + consumer probe)
npm run build       # compile to dist/
npm run clean       # remove dist/, coverage/
npm run artifacts:validate        # semantic validation of graphs/library
npm run artifacts:check           # verify library contentHash values without writing
npm run artifacts:restamp-hashes  # re-stamp library contentHash values after edits
npm run package:check             # build + npm pack + consumer probe of the packed artifact
npm run smoke:pack                # npm pack + install + consumer probe (after build)
npm run test:coverage
```

## License

MIT. See `LICENSE`.
