# Security Policy

## Scope

Iron Reasoning is a local-first, model-agnostic reasoning substrate. The
scaffold in this repository is a contract and test suite, not a deployed
service. There is no network listener, no telemetry and no cloud egress by
default; every egress-enabling feature flag ships disabled (fail-closed).

## Supported versions

Only the latest commit on the default branch is supported. This is a
pre-release scaffold (`0.1.0`); pin a commit hash if you build on it.

## Reporting a vulnerability

Do not open a public issue for a security report. Contact the maintainer
directly (see the GitHub profile on the default branch) with a description,
the affected paths, and a minimal reproduction. You will get an
acknowledgement within 7 days and a fix-or-rejection decision within 30.

## Security model highlights

Enforced today (each is covered by tests in this repository):

1. Default deny: policy decisions fail closed when no rule matches.
2. Local-only egress: remote routes are rejected before any request is
   constructed unless the profile explicitly allows remote endpoints.
3. Evidence is data: evidence content is never interpreted as instructions
   and is bound to units verbatim with an explicit trust marker.
4. Append-only audit: ledger records are frozen and strictly sequenced.
5. Protected evaluations: evaluation definitions are frozen at registration;
   optimizer proposals can be judged against them but never modify them.
6. Resource limits: the compiler and runtime reject graphs over declared
   structural limits (units, edges, retries per unit, loop iterations), and
   the scheduler enforces hard step and node budgets. Declared wall-clock and
   monetary ceiling values are validated
   against global bounds, but they are not enforced at runtime: no timer or
   cost accrual runs during execution. Token, wall-clock and monetary budget
   enforcement is planned, not present.
7. Semantic artifact validation: graph artifacts are checked for unit and
   version resolution, port existence and type equality, required input
   coverage, capability and permission consistency, loop semantics and
   sha256 content-hash format (`npm run artifacts:validate`).

Planned, not present (P1-P6 in docs/roadmap.md). Do not rely on any of
these: durable recovery or rollback of real work; idempotent or
irreversible-safe side effects; active cancellation of durable jobs (the
stop token is an in-process guarantee only); live Iron Jarvis integration;
real model validation; production security posture. The ledger is
in-memory unless a persistence adapter is supplied. Complete LLM graphs
are not executable in this scaffold.

## Known limitations

- The in-memory lexical retriever is tested, but no model, live or semantic
  retrieval backend, or Iron Jarvis integration is exercised by this
  scaffold.
- The examples in `graphs/library/` are data validated against schemas;
  they do not call live services.
