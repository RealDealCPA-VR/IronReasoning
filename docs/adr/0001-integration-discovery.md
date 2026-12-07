# ADR 0001: Integration discovery status

Status: Open. Supersedes nothing. Superseded by a future ADR only when the Iron Jarvis source repository is available for inspection.

## Context

The Iron Reasoning PRD makes integration discovery the mandatory first task: inspect the actual IJ repository and document real extension points with file paths and interfaces before building anything that would import from it. This repository is a standalone scaffold precisely because that repository is absent from this folder. It imports no IJ code. Its standalone scheduler, registry, policy, router, and ledger are non-integrated reference implementations, not claims about or replacements for Iron Jarvis services. When integration is discovered, existing IJ services are to be reused rather than replaced.

## Decision

Actual IJ integration paths are unresolved because the Iron Jarvis source repository is absent. This ADR therefore records no file paths and names no IJ modules, services or entry points. No path in this document or elsewhere in this repo should be read as a claim about the IJ codebase.

When the repository is available, discovery must produce, for each extension point below, the actual file path, the actual interface or contract, the owner module and the migration risk. Reuse existing IJ services; do not build parallel schedulers, policy engines or tool registries.

## Conceptual extension points to discover

Checklist. Each item is a question about the IJ repository, not an assertion that it exists or is named this way.

1. Intent discovery: where user intent enters the system and how it is represented.
2. Capability registry: how tools and capabilities register, authorize and meter.
3. Memory: where factual memory lives, its scoping and provenance rules.
4. Skills: how existing skills are stored, invoked and versioned.
5. Model profiles: how model availability, cost and confidence are recorded per operation.
6. Routing: how requests select executors today, and what hooks exist to add a route.
7. Workflows: how multi-step work is expressed and resumed.
8. Run ledger: whether an append-only run record exists and its shape.
9. Independent verification: what checkers exist and how verdicts are recorded.
10. Improvements: the existing improvement pipeline this project must feed, not replace.
11. Sealed execution: whether experiments can run isolated with no production writes.
12. Permissions and local-only scope: how client, folder and network scope are enforced, and where egress is denied.
13. Scheduling: how background and scheduled work run today.
14. Emergency stop: how work is cancelled and what guarantees no autonomous rearming.
15. UX surfaces: which existing run-detail and improvements screens can host graph state.

## Consequences

Until discovery completes, this repository stays standalone. All contracts are language-neutral and carry no assumption about IJ internals. The PRD's names are conceptual; this scaffold's names are its own. A future ADR will either record the discovered paths or record why integration is blocked.
