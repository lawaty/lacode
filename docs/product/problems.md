# Problems and requirements

This page describes the product problems independently of implementation details.

## 1. Model and provider unreliability

Models may be unavailable, rate-limited, quota-exhausted, slow, or constrained by context/output limits. Different model IDs may consume the same account or provider quota. A model being reachable does not make it suitable for every delegated task.

**Requirement:** choose from operationally eligible candidates, account for shared quota identities and capacity, and explain why candidates were selected or skipped.

## 2. Dispatch retries burden the primary agent

Today, a primary agent may have to retry subagent dispatch one model at a time. This is mechanical orchestration, not valuable reasoning.

**Requirement:** the primary agent expresses the delegation once. LaCode attempts eligible candidates in policy order, advances only after a confirmed safe-to-retry startup failure, and returns one consolidated failure if no candidate starts.

## 3. Ambiguous starts can create duplicate work

Session creation or acceptance of an asynchronous prompt does not prove that a worker is actually executing. Retrying an ambiguous start can create two workers editing the same files.

**Requirement:** define meaningful progress using runtime evidence. Reconcile ambiguous outcomes before retrying. Never treat mere session creation or API acceptance as proof of successful handoff.

## 4. Workers can stall or loop

A worker may repeat low-value tool calls, stop making progress, or become unresponsive while retaining capacity.

**Requirement:** observe worker lifecycle, detect hangs/pathological loops, stop safely, and retain a resumable identity and context. A later stall is not a dispatch retry.

## 5. Context is repeatedly rediscovered

Agents repeatedly spend tokens rediscovering repository structure, important entry points, conventions, and boundaries.

**Requirement:** maintain a concise, validated project knowledge map. Updates must be evidence-based, bounded, and capable of representing uncertainty or drift.

## 6. Concurrent work is difficult to understand

Multiple sessions can complete, fail, or wait for input without the user noticing. Timeline and notification delivery can themselves fail.

**Requirement:** expose useful read models and notifications while keeping them projections—not authorities for worker state. Support local and remote-session awareness where practical.

## 7. Operational complexity accumulates

Features implemented as intertwined hooks, scripts, prompts, and shared mutable files become difficult to reason about.

**Requirement:** give each capability an owner, define use cases and contracts, isolate runtime integration, and test business rules independently.

## Cross-cutting quality attributes

| Attribute | Required behavior |
|---|---|
| Safety | No duplicate worker from blind retry; no broader permissions than intended. |
| Reliability | Bounded retries, explicit outcomes, idempotent release, recoverable worker identity. |
| Economy | Shared quota accounting, weighted capacity, explicit paid reserve policy. |
| Observability | Correlation IDs, candidate reasons, state transitions, safe diagnostics. |
| Testability | Pure policies and use cases testable with fakes and deterministic clocks. |
| Maintainability | Small cohesive modules; no abstraction without a concrete invariant. |
| Portability | Project knowledge does not depend on OpenCode session identifiers or APIs. |
