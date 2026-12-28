# Design decisions

This page records accepted direction. Revisit a decision when new evidence demonstrates a material problem; do not reopen it merely to pursue abstraction for its own sake.

## D-001 — OpenCode-specific runtime, portable knowledge

**Decision:** OpenCode is the supported runtime. Project knowledge formats and agent-facing knowledge remain runtime-agnostic.

**Reason:** Core delegation depends on OpenCode's primary-agent/subagent model. Supporting every runtime would dilute the product. Repository context has independent value across agents.

## D-002 — Modular monolith

**Decision:** One plugin/package with bounded contexts, application use cases, contracts, and infrastructure adapters.

**Reason:** This is a single-user developer tool, not a distributed system. Explicit modules solve the current maintainability problem without operational overhead.

## D-003 — Model-first, TDD development

**Decision:** Define context ownership, domain concepts/invariants, use cases, and contracts before implementation. Write failing behavioral tests before production code.

**Reason:** The current risk is hidden coupling and lifecycle ambiguity, not a lack of abstractions.

## D-004 — Retry only before meaningful progress

**Decision:** Dispatch may advance to another candidate only after a confirmed pre-start failure. Once meaningful progress begins, return a durable receipt and hand lifecycle responsibility to Worker Lifecycle. Ambiguous starts are reconciled before retry.

**Reason:** This avoids duplicate work and conflicting edits while still solving provider startup failures.

## D-005 — Distinct LaCode dispatch tool

**Decision:** A custom dispatch capability must have a unique tool identity and must not impersonate or shadow native OpenCode `task`.

**Reason:** Native Task has host lifecycle semantics. Keep it available until the custom path proves equivalent permissions, cancellation, resume, parent-child discoverability, and observability.

## D-006 — Ordered capacity policy, not tier framework

**Decision:** Preserve ordinary, standby, and paid last-resort semantics using ordered candidate policy. Do not create explicit tier bucket objects unless a concrete invariant requires them.

**Reason:** The existing ordered-slot approach already expresses the behavior. New abstractions must earn their cost.

## D-007 — Operational suitability is not intelligence

**Decision:** Model pool scoring may use availability, quota, context/output limits, latency, and observed reliability. It must not be described as reasoning/coding quality.

**Reason:** Those are the signals the system can measure honestly.

## D-008 — Lifecycle authority is separate from experience projections

**Decision:** Worker state and capacity claims are authoritative. Timeline, notifications, and TUI sections are derived projections.

**Reason:** A missed notification or broken timeline must never change worker truth.

## D-009 — Preserve proven Cartographer behavior, redesign its internals

**Decision:** Retain concise project maps, validation, drift awareness, and explicit uncertainty. Do not preserve old prompt/code structure merely for compatibility.

**Reason:** This capability demonstrably reduces repeated exploration; its current implementation can still be simplified.

## D-010 — Smallest adequate persistence

**Decision:** Start with versioned file/host persistence where it satisfies concurrency and restart guarantees. Introduce a database only with evidence.

**Reason:** Avoid operational complexity for a personal plugin while protecting critical state.

## D-011 — No blind retry of non-idempotent operations

**Decision:** Runtime starts, stop/resume, and persistence transitions require idempotency or reconciliation before retry.

**Reason:** Ambiguous network/runtime outcomes are not equivalent to failure.

## D-012 — No compatibility as an end in itself

**Decision:** Greenfield implementation may replace old internals and remove obsolete docs. Reuse only behavior, data formats, and utilities that prove valuable.

**Reason:** The legacy tag is the recovery reference; the new design should not inherit accidental complexity.
