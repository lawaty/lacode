# Development method

## Feature-first implementation

Work vertically inside the owning bounded context. For each capability, use this order:

1. **Context:** define ownership, responsibility, and boundaries.
2. **Domain:** identify entities/value objects, state transitions, invariants, and policies.
3. **Application:** define use cases, inputs, outputs, and feature-owned ports.
4. **Infrastructure:** implement the adapters this feature needs (OpenCode, filesystem, provider, process, OS).
5. **Delivery:** expose tools, hooks, commands, CLI/TUI, or notifications from this feature only where required.
6. **Composition:** wire completed feature modules in the delivery roots: `src/index.ts` for the server plugin and `src/tui.ts` for the TUI plugin.

Do not create abstractions or directories just to satisfy a template. A small capability may live in one cohesive module while respecting dependency direction. There is no global infrastructure/application/domain/contracts layer.

## TDD loop

For each behavior:

1. Write a failing test for the observable behavior.
2. Run it and confirm it fails for the expected reason.
3. Implement the smallest change that makes it pass.
4. Run focused tests, then the relevant suite.
5. Refactor without changing behavior.
6. Add contract/integration tests when crossing a runtime boundary.

Tests should describe behavior and invariants, not mirror private implementation details. Keep tests grouped by feature and layer.

## Work slicing

- Deliver one vertical capability slice at a time.
- Keep changes small enough to review and revert.
- Do not mix unrelated refactors with behavior changes.
- Update the owning feature's domain/contracts/docs when behavior changes.
- Record material architectural changes in this document or an ADR.
- Do not mark a capability complete based only on compilation.

## Engineering rules

- Inject clock, IDs, persistence, and runtime clients.
- Prefer fake clocks and deterministic event streams over sleeps.
- Prefer typed expected failures to repeated string matching.
- Log correlation IDs and decision reasons, never credentials.
- Keep public contracts small; version persisted data.
- Do not retry non-idempotent operations without idempotency/reconciliation.
- Preserve permissions no broader than the intended subagent policy.
- Do not merge untested lifecycle changes.
