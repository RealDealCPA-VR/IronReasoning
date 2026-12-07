# Operating limits

Two kinds of limit live here. ENFORCED limits are refused in code today: exceeding them fails compilation, validation or scheduling. PLANNED limits are declared contract shapes (bounds objects, schema fields, ledger records) with no executor to enforce them yet; they are not claims of enforcement. Source of truth: `src/domain/limits.ts` (`GLOBAL_LIMIT_BOUNDS`), `src/compiler/compile.ts`, `src/runtime/scheduler.ts`, and the `limits` objects in `schemas/graph.schema.json` and `schemas/reasoning-unit.schema.json`.

Enforced today:

1. Bounded loop iterations: 1,000 maximum for any single loop (semantic artifact validator); example graphs declare 10 and 25.
2. Units per compiled graph: 10,000 (compiler).
3. Edges per graph: 50,000 (compiler).
4. Retries per unit in the scheduler: 5, and the scheduler's per-run step budget is enforced against `RunBudget.maxSteps`.
5. Local-only mode: the routing module refuses remote endpoints unless a profile explicitly allows them. The scaffold contains no egress path of any kind; logging of real egress in the run ledger is planned with P2.

Planned, contract shapes only (declared, not enforced):

6. Wall clock per run: 600,000 ms (10 minutes) is a declared bound and a schema field; no executor measures wall clock in this scaffold.
7. Monetary budget per run: 100,000.00 decimal (USD scale), optional per run; declared bound only, no money metering exists.
8. Evidence bindings per unit: 100 is a declared bound on `GLOBAL_LIMIT_BOUNDS`; no validator counts evidence bindings per unit yet.
9. Token budgets (`maxTotalTokens`, per-unit `maxTokens`) are schema fields and ledger-record shapes; with no model wired in, nothing consumes tokens, so nothing enforces them. Endurance and concurrency behavior is P6 work.

Stands regardless:

10. Retries are bounded and visible (cap enforced by the scheduler). There are no irreversible operations in this scaffold at all; nothing here performs a side effect on the world, so there is nothing to retry blindly. Irreversible-operation handling is planned with P6.
11. Artifact content is data only: no executable predicates, no eval strings, no instructions from evidence.
12. Promotion: no automatic production promotion; every promotion is reviewed, versioned and reversible, with pinned versions for active runs.
13. Emergency stop: the in-process stop token halts the scheduler loop and queued work and cannot rearm itself. This is an in-memory guarantee only; there is no durable job to cancel. Durable cancellation is planned with P1 recovery work.

Known gaps, stated plainly: no real model is wired in this scaffold, so token and wall-clock limits are contract shapes until an executor exists. Bounded loops are validated and compiled but not executed end to end; there is no full loop runtime. The ledger is in-memory unless a persistence adapter is supplied, and there is no durable recovery. The persisted artifact vocabulary is closed at six capability names, while the runtime `CapabilityRegistry` accepts any validated name registered before sealing. Integration paths are unresolved pending ADR 0001. Budget and limits tests cover rejection paths; endurance and concurrency behavior is P6 work. Idempotent side effects do not exist here because no side effects exist here.
