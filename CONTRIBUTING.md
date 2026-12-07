# Contributing

## Ground rules

1. Do not modify `Iron Reasoning.md`. It is the product requirements document and is kept verbatim.
2. Local-first is a hard constraint. Default egress is deny. Any change that adds a network path must route through the explicit `allow-remote` profile plus the `cloudModelEgress` feature flag, and must add tests proving the deny-by-default path. Where the future executor uses capabilities, such paths require capability and policy authorization; there is no separate capability egress grant today.
3. Determinism first. Scheduler iteration order, money math and verification must be reproducible. Money is decimal strings, never floats.
4. Fail closed. Policies, permissions and feature flags default to off/deny when anything is missing, malformed or unversioned.
5. Ledger is append-only. No update or delete paths, in memory or otherwise.

## Workflow

1. Node 22: `nvm use`.
2. `npm install`.
3. Make the change with tests.
4. `npm run check` must pass. `npm run build` must pass.
5. Do not commit `dist/`, `coverage/` or `node_modules/`.

## Conventions

1. TypeScript strict, ESM only, NodeNext resolution.
2. JSON Schemas live in `schemas/`, are AJV-compatible, and are validated by `npm run schema:validate`.
3. Example graphs live in `graphs/library/` and must validate against the schemas.
4. Architecture decisions go through `docs/adr/` with a new numbered ADR.
