# LaCode

**A reliability and control layer for agent-assisted software development.**

LaCode improves the reliability, economy, continuity, and observability of delegated coding work inside OpenCode. It handles the operational mechanics that should not consume the primary agent's attention: model capacity, dispatch, worker lifecycle, project knowledge, and session experience.

LaCode is OpenCode-specific at the runtime boundary. Its project knowledge and engineering principles remain portable.

## Start here

- [Product overview](product/overview.md) — purpose, audience, goals, non-goals.
- [Problems and requirements](product/problems.md) — the problems the system must solve.
- [Architecture](architecture/overview.md) — structure and dependency rules.
- [Bounded contexts](architecture/contexts.md) — ownership and boundaries.
- [Domain model](architecture/domain-model.md) — concepts, states, invariants.
- [Use cases](architecture/use-cases.md) — application behavior.
- [Contracts](architecture/contracts.md) — runtime-independent boundaries.
- [Design decisions](architecture/design-decisions.md) — accepted choices and rationale.
- [Development method](engineering/development.md) — model-first and TDD workflow.
- [Testing strategy](engineering/testing.md) — test layers and critical scenarios.
- [Retained capabilities](capabilities/retained-capabilities.md) — useful behavior learned from the previous implementation.

## Design at a glance

LaCode is a modular monolith, not a distributed platform. Its core is organized around bounded contexts and use cases. OpenCode, filesystem, provider, process, and operating-system APIs are infrastructure adapters. CLI/TUI, tools, hooks, and notifications are delivery mechanisms—not a separate presentation layer requirement.

```text
OpenCode plugin entry
        |
  delivery adapters
        |
  application use cases
        |
  bounded contexts / domain policies
        |
  contracts (ports and DTOs)
        |
  infrastructure adapters
```

The implementation should be small enough to understand, with abstractions introduced only to protect meaningful boundaries or invariants.
