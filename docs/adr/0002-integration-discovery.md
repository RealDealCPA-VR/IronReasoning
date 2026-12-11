# ADR 0002: Iron Jarvis integration discovery

Status: Accepted. Closes the discovery gate of ADR 0001, which is marked Superseded by this ADR. All paths verified by direct inspection of the Iron Jarvis repository at C:\Users\VR\Projects\Iron-Jarvis on 2026-12-10 (package `iron_jarvis`, version 1.518.0, Python 3.12, FastAPI daemon under src/iron_jarvis/daemon/app.py).

## Rule

Iron Reasoning imports nothing from `iron_jarvis`. The two systems meet through three seams only: (1) a thin adapter package that converts IJ types to our language-neutral contracts, (2) IJ services used in place of our reference implementations, and (3) sealed experiments that run against IJ copies with production writes disabled. No parallel scheduler, policy engine, or tool registry is shipped to IJ.

## Discovered extension points

1. Intent. Intent enters as a turn, not a parsed intent object: src/iron_jarvis/core/turns.py and core/turn_ref.py (turn identity, scope ContextVars); agents/orchestrator.py (agent loop per turn). Adapter maps our CapabilityInput prompt to a turn-scoped agent request. Risk: low; turns are stable and documented.

2. Capability registry. IJ registers tools via src/iron_jarvis/tools/base.py (`Tool` ABC, `ToolContext`, `SpendCheck`, `RiskClass`) and tools/builtins.py. Gap-filling requests are rows, not verbs: capability/models.py (`CapabilityProposalRecord`, `signature` suppression, fail-closed `custom:<name>`). Our registry maps to IJ tool registration; unmet capabilities file proposals rather than auto-granting. Risk: medium; our CapabilityName must be reconciled to IJ tool names, covered by permission-reconciliation tests.

3. Memory. Durable memory is the hermes-brain markdown stack: ltm/brain.py (`MarkdownBrainConnector`) over ltm/base.py; retrieval in memory/retrieval.py and memory/recall.py; provenance/origin rules in memory/origin.py. No SSNs/EINs in memory (policy). Our EvidenceReference freshness maps to per-snapshot dates; the wiki is current only to its export date. Risk: low.

4. Skills. Stored as skill directories with frontmatter: skills/loader.py (`Skill`, `read_skill_md`, `save_skill`), invocation via skills/trigger.py and skills/tools.py, versioning in skills/bundles.py. Our reusable graph library is exposed as a skill bundle, not as code IJ imports. Risk: low.

5. Model profiles. Providers: providers/manager.py (adapters, CLI presence), providers/claude_models.py, providers/pricing.py, providers/budget.py (per-run USD budget), eval/usage_view.py. Cost and role records feed our ModelProfile. Risk: medium; IJ is the source of truth, our routing must read from it, not duplicate it.

6. Routing. providers/routing.py (`derive_tiers`, `cheapest`, `model_rank`) and providers/router.py; egress gate providers/egress.py (`stays_on_this_network`, `LOCAL_ONLY` ContextVar, `check_egress`) — the semantic twin of our src/routing (isLocalEndpoint, EgressViolationError). Our router maps to IJ tiers; local-only mode delegates to IJ's gate. Risk: low; the two fail closed the same way.

7. Workflows. Multi-step work: workflows/engine.py (`WorkflowDef`, `Step`, `WorkflowEngine`, `cancel_tool_steps`), persistence workflows/store.py (`WorkflowRecord`, `WorkflowRunRecord`), resumable outcomes in workflows/step_outcome.py. Our ReasoningUnit graphs run as IJ workflow steps; our checkpoint store maps to WorkflowRunRecord. Risk: medium; loop semantics differ (our bounded loops are stricter than IJ steps), so loops execute inside the sealed runtime, not as IJ steps.

8. Run ledger. IJ keeps session/transcript records (agents/transcript.py, history/index.py) rather than a generic append-only chain. Our Ledger stays the record for sealed runs and is written under an IJ work directory; it does not try to be IJ's store. Risk: low; duplication is deliberate and scoped.

9. Independent verification. IJ has an evaluator: eval/evaluation.py (`Evaluator`) and eval/models.py; git-native review via src/iron_jarvis/git/. Our Verifier verdicts are written to the ledger and surfaced through IJ's outcome records (agents/outcome.py). Risk: low.

10. Improvements. improvement/engine.py (`ImprovementEngine.record_outcome`, rescore) plus learning/ modules. Our Optimizer feeds outcome records; it never edits IJ's evaluator (same rule as our policy: the evaluator is not editable by the optimizer). Risk: low.

11. Sealed execution. IJ has a sandbox (src/iron_jarvis/sandbox/) and a global autonomy kill switch (core/config.py `autonomy_kill_switch`, POST /autonomy/kill in daemon/app.py). Sealed experiments run in the sandbox with production DB writes disabled; feature flag `ironReasoning.sealed` defaults off. Risk: medium; verify sandbox has no DB credentials before any live experiment.

12. Permissions and local-only scope. core/permissions: tools/permissions.py plus core/grants.py, core/risk_door.py, core/fs_policy.py (workspace lock: home_lock.py); network scope in providers/egress.py. Our permission reconciliation maps our requiredPermissionForTool to IJ's mode table with fail-closed defaults. Risk: low.

13. Scheduling. scheduling/service.py (`Scheduler` on apscheduler) with parked_runs.py and run_outcome.py; backgrounds/ for long jobs. Our recurring sealed benchmarks are IJ scheduled jobs that only touch the sealed runtime. Risk: low.

14. Emergency stop. Global: autonomy_kill_switch above; per-workflow: workflows/engine.py `cancel_tool_steps`; scheduler StopToken mirrors the same semantics (no rearm after stop; daemon/app.py refuses work while the kill switch is on via `_EmergencyStopOn`). Our EmergencyStop maps to it; we never kill processes we did not start. Risk: low.

15. UX surfaces. Next.js dashboard: dashboard/app/agents/page.tsx, dashboard/app/autonomy/page.tsx, dashboard/app/artifacts/page.tsx (all exist). Graph run state renders under the agents/autonomy pages reading from the ledger, added as new dashboard routes, not by modifying existing pages. Risk: low.

## Consequences

P0's discovery gate is satisfied: integration points are named with real paths. ADR 0001 is closed as superseded. The scaffold remains standalone by design; the adapter package is the next artifact to build, and it lives in Iron Reasoning and imports IJ only behind the sealed feature flag. Any path that changes in IJ is caught by an integration smoke test to be added with the first adapter.

## Checklist for the first adapter

1. `iron_reasoning_adapter` package: turn in, ledger out, tool calls proxied to IJ ToolContext.
2. Egress: our router consults IJ check_egress; local-only tests assert zero cloud calls.
3. Permissions: permission-reconciliation tests extended to IJ tool names.
4. Emergency stop: StopToken wired to autonomy_kill_switch state; no rearm.
