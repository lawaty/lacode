# LaCode

**A reliability and control layer for agent-assisted software development in OpenCode.**

LaCode makes delegated coding work more dependable, economical, continuous, and observable. It manages model capacity, dispatch, worker lifecycle, project knowledge, and the developer experience around long-running agent work.

## Read the project top-down

1. [Product overview](product/overview.md) — what LaCode is and what it aims to improve.
2. [Problems and requirements](product/problems.md) — why the product exists.
3. [Architecture overview](architecture/overview.md) — the system's overall shape and principles.
4. [Bounded contexts](architecture/contexts.md) — the major capabilities and how they collaborate.
5. [Capability scope](capabilities/retained-capabilities.md) — what is required, deferred, and its implementation status.

These pages provide the holistic view. They intentionally avoid detailed entity specifications and implementation contracts.

## Technical reference

Consult these when changing a particular part of the system:

- [Domain model](reference/domain-model.md) — detailed concepts, states, and invariants.
- [Application workflows](reference/use-cases.md) — use-case steps and failure handling.
- [Contracts](reference/contracts.md) — ports, DTOs, and integration boundaries.
- [Design decisions](reference/design-decisions.md) — accepted decisions, constraints, and rationale.

## Engineering

- [Development method](engineering/development.md)
- [Testing strategy](engineering/testing.md)
- [Configuration](engineering/configuration.md)

## Architectural summary

LaCode is a feature-first modular monolith. Each bounded context owns the domain, application, and infrastructure needed for its capability. OpenCode-specific behavior stays in feature-owned adapters. Entry points compose features; they do not own business policy.
